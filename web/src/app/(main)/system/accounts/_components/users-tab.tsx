"use client";

import * as React from "react";

import { EllipsisVerticalIcon, PlusIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useAccount } from "@/components/account-provider";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { localizedError } from "@/i18n/errors";
import { api } from "@/lib/api";
import type { AccountRole, UserAccount } from "@/lib/types";

type Action = "makeAdmin" | "makeViewer" | "disable" | "delete";

const CONFIRM: Record<Action, { title: string; notice: string }> = {
  makeAdmin: { title: "accounts.confirmMakeAdmin", notice: "accounts.adminWarning" },
  makeViewer: { title: "accounts.confirmMakeViewer", notice: "accounts.signOutNotice" },
  disable: { title: "accounts.confirmDisable", notice: "accounts.disableNotice" },
  delete: { title: "accounts.confirmDelete", notice: "accounts.deleteNotice" },
};

export function UsersTab() {
  const { t, i18n } = useTranslation();
  const { account } = useAccount();
  const [data, setData] = React.useState<{ builtin: string; users: UserAccount[] } | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const [creating, setCreating] = React.useState(false);
  const [resetting, setResetting] = React.useState<UserAccount | null>(null);
  const [confirming, setConfirming] = React.useState<{ action: Action; user: UserAccount } | null>(null);
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      setData(await api.users());
      setError(null);
    } catch (cause) {
      setError(cause);
    }
  }, []);
  React.useEffect(() => {
    void load();
  }, [load]);

  const run = async (user: UserAccount, action: Action | "enable") => {
    setBusy(true);
    try {
      if (action === "delete") await api.deleteUser(user.id);
      else if (action === "makeAdmin") await api.updateUser(user.id, { role: "admin" });
      else if (action === "makeViewer") await api.updateUser(user.id, { role: "viewer" });
      else await api.updateUser(user.id, { disabled: action === "disable" });
      toast.success(t(action === "delete" ? "accounts.deleted" : "accounts.updated", { username: user.username }));
      setConfirming(null);
    } catch (cause) {
      toast.error(t("accounts.failed", { message: localizedError(cause, t) }));
    } finally {
      setBusy(false);
      void load();
    }
  };

  const you = <Badge variant="outline">{t("accounts.you")}</Badge>;

  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <div className="flex justify-end">
          <Button size="sm" onClick={() => setCreating(true)}>
            <PlusIcon data-icon="inline-start" />
            {t("accounts.create")}
          </Button>
        </div>
        {error ? (
          <p role="alert" className="text-destructive text-sm">
            {t("accounts.loadFailed", { message: localizedError(error, t) })}
          </p>
        ) : null}
        {data ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("accounts.username")}</TableHead>
                <TableHead>{t("accounts.role")}</TableHead>
                <TableHead>{t("accounts.status")}</TableHead>
                <TableHead>{t("accounts.lastLogin")}</TableHead>
                <TableHead>{t("accounts.createdBy")}</TableHead>
                <TableHead className="w-16 text-right">{t("accounts.actions")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow>
                <TableCell>
                  <span className="mr-2 font-medium">{data.builtin}</span>
                  <Badge variant="secondary" title={t("accounts.builtinHelp")}>
                    {t("accounts.builtin")}
                  </Badge>{" "}
                  {account.id === 0 ? you : null}
                </TableCell>
                <TableCell>{t("account.role.admin")}</TableCell>
                <TableCell>{t("accounts.enabled")}</TableCell>
                <TableCell className="text-muted-foreground">—</TableCell>
                <TableCell className="text-muted-foreground">—</TableCell>
                <TableCell />
              </TableRow>
              {data.users.map((user) => (
                <TableRow key={user.id}>
                  <TableCell>
                    <span className="mr-2 font-medium">{user.username}</span>
                    {user.id === account.id ? you : null}
                  </TableCell>
                  <TableCell>{t(`account.role.${user.role}`)}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {user.disabled ? (
                        <Badge variant="destructive">{t("accounts.disabled")}</Badge>
                      ) : (
                        <span>{t("accounts.enabled")}</span>
                      )}
                      {user.must_change_password ? <Badge variant="outline">{t("accounts.mustChange")}</Badge> : null}
                    </div>
                  </TableCell>
                  <TableCell className="text-muted-foreground text-xs tabular-nums">
                    {user.last_login_at
                      ? new Date(user.last_login_at).toLocaleString(i18n.resolvedLanguage)
                      : t("accounts.never")}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{user.created_by || "—"}</TableCell>
                  <TableCell className="text-right">
                    {user.id === account.id ? null : (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t("accounts.actionsFor", { username: user.username })}
                          >
                            <EllipsisVerticalIcon />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            onClick={() =>
                              setConfirming({ action: user.role === "admin" ? "makeViewer" : "makeAdmin", user })
                            }
                          >
                            {t(user.role === "admin" ? "accounts.makeViewer" : "accounts.makeAdmin")}
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => setResetting(user)}>
                            {t("accounts.resetPassword")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={busy}
                            onClick={() =>
                              user.disabled ? void run(user, "enable") : setConfirming({ action: "disable", user })
                            }
                          >
                            {t(user.disabled ? "accounts.enable" : "accounts.disable")}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            className="text-destructive focus:text-destructive"
                            onClick={() => setConfirming({ action: "delete", user })}
                          >
                            {t("accounts.delete")}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : null}
      </CardContent>

      {creating ? <CreateDialog onClose={() => setCreating(false)} onDone={load} /> : null}
      {resetting ? <ResetDialog user={resetting} onClose={() => setResetting(null)} onDone={load} /> : null}
      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && !busy && setConfirming(null)}>
        {confirming ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t(CONFIRM[confirming.action].title, { username: confirming.user.username })}
              </AlertDialogTitle>
              <AlertDialogDescription>{t(CONFIRM[confirming.action].notice)}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>{t("common.cancel")}</AlertDialogCancel>
              <Button
                variant={confirming.action === "makeViewer" ? "default" : "destructive"}
                disabled={busy}
                onClick={() => void run(confirming.user, confirming.action)}
              >
                {t("accounts.confirm")}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
    </Card>
  );
}

function CreateDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [username, setUsername] = React.useState("");
  const [role, setRole] = React.useState<AccountRole>("viewer");
  return (
    <PasswordForm
      title={t("accounts.create")}
      description={t("accounts.createHelp")}
      ready={username.trim() !== ""}
      onClose={onClose}
      onSubmit={async (password) => {
        const user = await api.createUser({ username: username.trim(), role, password });
        toast.success(t("accounts.created", { username: user.username }));
        onDone();
      }}
    >
      <Field>
        <FieldLabel htmlFor="account-username">{t("accounts.username")}</FieldLabel>
        <Input
          id="account-username"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={32}
        />
        <FieldDescription>{t("accounts.usernameHelp")}</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="account-role">{t("accounts.role")}</FieldLabel>
        <NativeSelect
          id="account-role"
          value={role}
          onChange={(event) => setRole(event.target.value === "admin" ? "admin" : "viewer")}
        >
          <NativeSelectOption value="viewer">{t("account.role.viewer")}</NativeSelectOption>
          <NativeSelectOption value="admin">{t("account.role.admin")}</NativeSelectOption>
        </NativeSelect>
        {role === "admin" ? <FieldDescription>{t("accounts.adminWarning")}</FieldDescription> : null}
      </Field>
    </PasswordForm>
  );
}

function ResetDialog({ user, onClose, onDone }: { user: UserAccount; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  return (
    <PasswordForm
      title={t("accounts.resetPassword")}
      description={t("accounts.resetHelp", { username: user.username })}
      ready
      onClose={onClose}
      onSubmit={async (password) => {
        await api.resetUserPassword(user.id, password);
        toast.success(t("accounts.updated", { username: user.username }));
        onDone();
      }}
    />
  );
}

function PasswordForm({
  title,
  description,
  ready,
  children,
  onClose,
  onSubmit,
}: {
  title: string;
  description: string;
  ready: boolean;
  children?: React.ReactNode;
  onClose: () => void;
  onSubmit: (password: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [password, setPassword] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await onSubmit(password);
      onClose();
    } catch (cause) {
      setError(cause);
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            {children}
            <Field>
              <FieldLabel htmlFor="account-password">{t("accounts.initialPassword")}</FieldLabel>
              <Input
                id="account-password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </Field>
            {error ? (
              <p role="alert" className="text-destructive text-sm">
                {localizedError(error, t)}
              </p>
            ) : null}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={saving || !ready || !password}>
              {t(saving ? "accounts.saving" : "accounts.confirm")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
