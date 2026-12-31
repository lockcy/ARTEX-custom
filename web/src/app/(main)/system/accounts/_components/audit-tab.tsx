"use client";

import * as React from "react";

import { RefreshCwIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { localizedError } from "@/i18n/errors";
import { api } from "@/lib/api";
import type { AccountAuditEntry } from "@/lib/types";

const PAGE_SIZE = 50;

// Common operations get a name; the rest show their request line only.
const OPERATIONS: [RegExp, string][] = [
  [/^POST \/api\/auth\/login$/, "login"],
  [/^POST \/api\/auth\/change-password$/, "changePassword"],
  [/^POST \/api\/users$/, "createUser"],
  [/^POST \/api\/users\/\d+\/password$/, "resetPassword"],
  [/^PATCH \/api\/users\/\d+$/, "updateUser"],
  [/^DELETE \/api\/users\/\d+$/, "deleteUser"],
  [/^POST \/api\/tasks$/, "createTask"],
  [/^POST \/api\/tasks\/[^/]+\/control$/, "controlTask"],
  [/^DELETE \/api\/tasks\/[^/]+$/, "deleteTask"],
  [/^PUT \/api\/settings$/, "settings"],
  [/^GET \/api\/exploration\/findings\/export$/, "exportFindings"],
  [/^GET \/api\/system\/backup\/export$/, "exportBackup"],
];

function ResultBadge({ status }: { status: number }) {
  const { t } = useTranslation();
  if (status < 400) return <Badge variant="secondary">{t("accounts.success")}</Badge>;
  return (
    <Badge variant="destructive">
      {t(status === 403 ? "accounts.denied" : "accounts.failure")} {status}
    </Badge>
  );
}

export function AuditTab() {
  const { t, i18n } = useTranslation();
  const [entries, setEntries] = React.useState<AccountAuditEntry[] | null>(null);
  const [hasMore, setHasMore] = React.useState(false);
  const [draft, setDraft] = React.useState("");
  const [username, setUsername] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null);
  const request = React.useRef(0);

  const load = React.useCallback(
    async (before?: number) => {
      const current = ++request.current;
      setLoading(true);
      setError(null);
      try {
        const page = await api.accountAudit({ username, before, limit: PAGE_SIZE });
        if (current !== request.current) return;
        setEntries((previous) => (before ? [...(previous ?? []), ...page.entries] : page.entries));
        setHasMore(page.has_more);
      } catch (cause) {
        if (current === request.current) setError(cause);
      } finally {
        if (current === request.current) setLoading(false);
      }
    },
    [username],
  );
  React.useEffect(() => {
    void load();
  }, [load]);

  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <p className="mr-auto text-muted-foreground text-sm">{t("accounts.auditHelp")}</p>
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (draft.trim() === username) void load();
              else setUsername(draft.trim());
            }}
          >
            <Input
              className="h-8 w-60"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={t("accounts.filterUser")}
              aria-label={t("accounts.filterUser")}
            />
            <Button type="submit" size="sm" variant="outline" disabled={loading}>
              <RefreshCwIcon data-icon="inline-start" />
              {t("accounts.refresh")}
            </Button>
          </form>
        </div>
        {error ? (
          <p role="alert" className="text-destructive text-sm">
            {t("accounts.loadFailed", { message: localizedError(error, t) })}
          </p>
        ) : null}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("accounts.time")}</TableHead>
              <TableHead>{t("accounts.account")}</TableHead>
              <TableHead>{t("accounts.operation")}</TableHead>
              <TableHead>{t("accounts.result")}</TableHead>
              <TableHead>{t("accounts.source")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries?.map((entry) => {
              const line = `${entry.method} ${entry.path}`;
              const operation = OPERATIONS.find(([pattern]) => pattern.test(line))?.[1];
              return (
                <TableRow key={entry.id}>
                  <TableCell className="whitespace-nowrap text-muted-foreground text-xs tabular-nums">
                    {new Date(entry.created_at).toLocaleString(i18n.resolvedLanguage)}
                  </TableCell>
                  <TableCell>
                    <span className="font-medium">{entry.username}</span>
                    {entry.role ? (
                      <span className="ml-2 text-muted-foreground text-xs">
                        {t(`account.role.${entry.role}`, { defaultValue: entry.role })}
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="max-w-md">
                    {operation ? <div>{t(`accounts.op.${operation}`)}</div> : null}
                    <code className="block truncate font-mono text-muted-foreground text-xs" title={line}>
                      {line}
                    </code>
                  </TableCell>
                  <TableCell>
                    <ResultBadge status={entry.status} />
                  </TableCell>
                  <TableCell className="font-mono text-muted-foreground text-xs">{entry.remote_addr}</TableCell>
                </TableRow>
              );
            })}
            {entries?.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">
                  {t("accounts.emptyAudit")}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
        {hasMore ? (
          <Button
            variant="outline"
            size="sm"
            className="self-center"
            disabled={loading}
            onClick={() => void load(entries?.at(-1)?.id)}
          >
            {t("accounts.loadMore")}
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
