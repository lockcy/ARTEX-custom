"use client";

import { useTranslation } from "react-i18next";

import { useAccount } from "@/components/account-provider";

export interface CurrentUser {
  id: string;
  name: string;
  avatar: string;
  role: string;
}

// The signed-in account in the shape the sidebar and the account menu display.
export function useCurrentUser(): CurrentUser {
  const { t } = useTranslation();
  const { account } = useAccount();
  return { id: String(account.id), name: account.username, avatar: "", role: t(`account.role.${account.role}`) };
}
