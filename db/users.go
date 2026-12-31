package db

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

// Account roles. A viewer can only read results; see server/access.go for the
// routes it may call.
const (
	RoleAdmin  = "admin"
	RoleViewer = "viewer"
)

// accountAuditKeep bounds account_audit the same way mcp_audit_log is bounded.
const accountAuditKeep = 50000

var (
	ErrUserNotFound = errors.New("user not found")
	ErrUserExists   = errors.New("username already exists")
	// ErrUserChanged means the row no longer holds the password the caller verified.
	ErrUserChanged = errors.New("user changed concurrently")
)

// User is a login account created by an administrator. The built-in ARTEX
// administrator is not stored here (see the note in schema.sql).
type User struct {
	ID                 int64      `json:"id"`
	Username           string     `json:"username"`
	Role               string     `json:"role"`
	Disabled           bool       `json:"disabled"`
	MustChangePassword bool       `json:"must_change_password"`
	CreatedBy          string     `json:"created_by"`
	LastLoginAt        *time.Time `json:"last_login_at"`
	CreatedAt          time.Time  `json:"created_at"`

	PasswordHash   string `json:"-"`
	SessionVersion int64  `json:"-"`
}

const userCols = `id, username, role, disabled, must_change_password, created_by, last_login_at, created_at, password_hash, session_version`

func scanUser(row interface{ Scan(...any) error }) (*User, error) {
	var u User
	err := row.Scan(&u.ID, &u.Username, &u.Role, &u.Disabled, &u.MustChangePassword, &u.CreatedBy,
		&u.LastLoginAt, &u.CreatedAt, &u.PasswordHash, &u.SessionVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrUserNotFound
	}
	if err != nil {
		return nil, err
	}
	return &u, nil
}

func (d *DB) ListUsers(ctx context.Context) ([]*User, error) {
	rows, err := d.QueryContext(ctx, `SELECT `+userCols+` FROM users ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*User{}
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

func (d *DB) UserByID(ctx context.Context, id int64) (*User, error) {
	return scanUser(d.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE id=$1`, id))
}

func (d *DB) UserByName(ctx context.Context, name string) (*User, error) {
	return scanUser(d.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE lower(username)=lower($1)`, name))
}

func (d *DB) CreateUser(ctx context.Context, username, role, passwordHash, createdBy string) (*User, error) {
	u, err := scanUser(d.QueryRowContext(ctx, `
INSERT INTO users(username, role, password_hash, created_by) VALUES ($1,$2,$3,$4) RETURNING `+userCols,
		username, role, passwordHash, createdBy))
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return nil, ErrUserExists
	}
	return u, err
}

// UpdateUserAccess changes the role and/or the disabled flag (nil = keep). Any
// real change invalidates the account's existing sessions.
func (d *DB) UpdateUserAccess(ctx context.Context, id int64, role *string, disabled *bool) (*User, error) {
	return scanUser(d.QueryRowContext(ctx, `
UPDATE users SET
    session_version = session_version + CASE
        WHEN role <> COALESCE($2, role) OR disabled <> COALESCE($3, disabled) THEN 1 ELSE 0 END,
    role = COALESCE($2, role),
    disabled = COALESCE($3, disabled),
    updated_at = now()
WHERE id=$1 RETURNING `+userCols, id, role, disabled))
}

// ResetUserPassword sets a password chosen by an administrator; the owner has
// to replace it at the next login.
func (d *DB) ResetUserPassword(ctx context.Context, id int64, passwordHash string) (*User, error) {
	return scanUser(d.QueryRowContext(ctx, `
UPDATE users SET password_hash=$2, must_change_password=true, session_version=session_version+1, updated_at=now()
WHERE id=$1 RETURNING `+userCols, id, passwordHash))
}

// ChangeUserPassword sets a password chosen by the owner. oldHash is the hash
// the caller verified, so a concurrent reset is never silently overwritten.
func (d *DB) ChangeUserPassword(ctx context.Context, id int64, oldHash, newHash string) (*User, error) {
	u, err := scanUser(d.QueryRowContext(ctx, `
UPDATE users SET password_hash=$3, must_change_password=false, session_version=session_version+1, updated_at=now()
WHERE id=$1 AND password_hash=$2 RETURNING `+userCols, id, oldHash, newHash))
	if errors.Is(err, ErrUserNotFound) {
		return nil, ErrUserChanged
	}
	return u, err
}

func (d *DB) TouchUserLogin(ctx context.Context, id int64) error {
	_, err := d.ExecContext(ctx, `UPDATE users SET last_login_at=now() WHERE id=$1`, id)
	return err
}

func (d *DB) DeleteUser(ctx context.Context, id int64) error {
	res, err := d.ExecContext(ctx, `DELETE FROM users WHERE id=$1`, id)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return ErrUserNotFound
	}
	return nil
}

// ReplaceSetting updates a setting only while it still holds old.
func (d *DB) ReplaceSetting(ctx context.Context, key, old, value string) (bool, error) {
	res, err := d.ExecContext(ctx, `UPDATE settings SET value=$3, updated_at=now() WHERE key=$1 AND value=$2`, key, old, value)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// AccountAuditEntry is one login or write request made by an account. The
// request body and the query string are never stored: they may hold secrets.
type AccountAuditEntry struct {
	ID         int64     `json:"id"`
	UserID     int64     `json:"user_id"`
	Username   string    `json:"username"`
	Role       string    `json:"role"`
	Method     string    `json:"method"`
	Path       string    `json:"path"`
	Status     int       `json:"status"`
	RemoteAddr string    `json:"remote_addr"`
	CreatedAt  time.Time `json:"created_at"`
}

// InsertAccountAudit appends a row and trims rows beyond the retention bound.
func (d *DB) InsertAccountAudit(ctx context.Context, e AccountAuditEntry) error {
	var id int64
	if err := d.QueryRowContext(ctx, `
INSERT INTO account_audit(user_id, username, role, method, path, status, remote_addr)
VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
		e.UserID, utf8Clean(e.Username), e.Role, e.Method, utf8Clean(e.Path), e.Status, e.RemoteAddr).Scan(&id); err != nil {
		return err
	}
	_, err := d.ExecContext(ctx, `DELETE FROM account_audit WHERE id <= $1`, id-accountAuditKeep)
	return err
}

// ListAccountAudit returns the newest rows. before > 0 pages backwards by id;
// username narrows to one account.
func (d *DB) ListAccountAudit(ctx context.Context, username string, before int64, limit int) ([]AccountAuditEntry, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := d.QueryContext(ctx, `
SELECT id, user_id, username, role, method, path, status, remote_addr, created_at
FROM account_audit
WHERE ($1 = '' OR lower(username) = lower($1)) AND ($2 = 0 OR id < $2)
ORDER BY id DESC LIMIT $3`, username, before, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AccountAuditEntry{}
	for rows.Next() {
		var e AccountAuditEntry
		if err := rows.Scan(&e.ID, &e.UserID, &e.Username, &e.Role, &e.Method, &e.Path, &e.Status, &e.RemoteAddr, &e.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// ActivityKind returns the kind of one activity row ("" when it is unknown).
func (d *DB) ActivityKind(ctx context.Context, id int64) (string, error) {
	var kind sql.NullString
	err := d.QueryRowContext(ctx, `SELECT kind FROM activity WHERE id=$1`, id).Scan(&kind)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return kind.String, err
}
