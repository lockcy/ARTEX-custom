"use client";

import { useTranslation } from "react-i18next";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

import { AuditTab } from "./_components/audit-tab";
import { UsersTab } from "./_components/users-tab";

export default function AccountsPage() {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h1 className="font-semibold text-xl tracking-tight">{t("accounts.title")}</h1>
        <p className="max-w-3xl text-muted-foreground text-sm">{t("accounts.subtitle")}</p>
      </div>
      <Tabs defaultValue="users" className="gap-4">
        <TabsList>
          <TabsTrigger value="users">{t("accounts.tabUsers")}</TabsTrigger>
          <TabsTrigger value="audit">{t("accounts.tabAudit")}</TabsTrigger>
        </TabsList>
        <TabsContent value="users">
          <UsersTab />
        </TabsContent>
        <TabsContent value="audit">
          <AuditTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
