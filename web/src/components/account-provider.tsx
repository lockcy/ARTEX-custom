"use client";

import * as React from "react";

import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { localizedError } from "@/i18n/errors";
import { api } from "@/lib/api";
import type { Account } from "@/lib/types";

type AccountContextValue = { account: Account; setAccount: (account: Account) => void };

// The layout always supplies the signed-in account. The default only serves pages
// rendered on their own (tests); the backend decides what a role may do either way.
const AccountContext = React.createContext<AccountContextValue>({
  account: { id: 0, username: "ARTEX", role: "admin", must_change_password: false },
  setAccount: () => undefined,
});

export function AccountProvider({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const [account, setAccount] = React.useState<Account | null>(null);
  const [error, setError] = React.useState<unknown>(null);

  const load = React.useCallback(() => {
    setError(null);
    api.me().then(setAccount, setError);
  }, []);
  React.useEffect(load, [load]);

  const value = React.useMemo(() => (account ? { account, setAccount } : null), [account]);
  if (value) return <AccountContext.Provider value={value}>{children}</AccountContext.Provider>;
  if (!error) return null;
  return (
    <div role="alert" className="flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-muted-foreground text-sm">{localizedError(error, t)}</p>
      <Button variant="outline" onClick={load}>
        {t("account.retry")}
      </Button>
    </div>
  );
}

export function useAccount(): AccountContextValue {
  return React.useContext(AccountContext);
}

export function useIsAdmin(): boolean {
  return useAccount().account.role === "admin";
}

// AdminOnly hides controls a viewer cannot use. It is a convenience, not the
// permission check: the backend refuses the request itself.
export function AdminOnly({ children }: { children: React.ReactNode }) {
  return useIsAdmin() ? children : null;
}
