"use client";

import { useEffect, useState } from "react";
import type { Account } from "@/lib/firefly/types";
import { Button, Field, Input, ModalSheet, Select } from "@/components/ui";

export function EditAccountModal({
  open,
  account,
  onClose,
  onSave,
  isSaving,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
  onSave: (payload: Partial<Account>) => void;
  isSaving: boolean;
}) {
  const [rendered, setRendered] = useState(open);

  if (open && !rendered) {
    setRendered(true);
  }

  useEffect(() => {
    if (!open && rendered) {
      const timer = window.setTimeout(() => setRendered(false), 240);
      return () => window.clearTimeout(timer);
    }
  }, [open, rendered]);

  if (!open && !rendered) return null;

  return (
    <EditAccountModalContent
      key={`${open}-${account.name}-${account.account_role ?? ""}-${account.liability_type ?? ""}-${account.liability_direction ?? ""}`}
      open={open}
      account={account}
      onClose={onClose}
      onSave={onSave}
      isSaving={isSaving}
    />
  );
}

function EditAccountModalContent({
  open,
  account,
  onClose,
  onSave,
  isSaving,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
  onSave: (payload: Partial<Account>) => void;
  isSaving: boolean;
}) {
  const [name, setName] = useState(account.name);
  const [role, setRole] = useState(account.account_role || "defaultAsset");
  const [liabilityType, setLiabilityType] = useState(
    account.liability_type ||
      (account.type === "debt" ? "debt" : account.type === "mortgage" ? "mortgage" : "loan"),
  );
  const [liabilityDirection, setLiabilityDirection] = useState(account.liability_direction || "debit");
  const [iban, setIban] = useState(account.iban || "");
  const [accountNumber, setAccountNumber] = useState(account.account_number || "");
  const [active, setActive] = useState(account.active ?? true);
  const [includeNetWorth, setIncludeNetWorth] = useState(account.include_net_worth ?? true);
  const [notes, setNotes] = useState(account.notes || "");

  const isAsset = account.type === "asset" || account.type === "cash";
  const isLiability =
    account.type === "liability" ||
    account.type === "liabilities" ||
    account.type === "loan" ||
    account.type === "debt" ||
    account.type === "mortgage" ||
    Boolean(account.liability_type);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    onSave({
      name: name.trim(),
      ...(isAsset ? { account_role: role || undefined } : {}),
      ...(isLiability
        ? {
            liability_type: liabilityType || undefined,
            liability_direction: liabilityDirection || "debit",
          }
        : {}),
      iban: iban.trim() || undefined,
      account_number: accountNumber.trim() || undefined,
      active,
      include_net_worth: includeNetWorth,
      notes: notes.trim() || undefined,
    });
  };

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      title="Edit Account"
      subtitle={`Update settings for ${account.name}`}
      maxWidth="max-w-lg"
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <Field label="Account name">
          {(id) => (
            <Input
              id={id}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Main Checking, Savings, Cash"
              required
              autoFocus
            />
          )}
        </Field>

        {isAsset && (
          <Field label="Account role">
            {(id) => (
              <Select id={id} value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="defaultAsset">Default asset account</option>
                <option value="savingAsset">Savings account</option>
                <option value="sharedAsset">Shared asset account</option>
                <option value="ccAsset">Credit card account</option>
                <option value="cashWalletAsset">Cash wallet</option>
              </Select>
            )}
          </Field>
        )}

        {isLiability && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Liability type">
              {(id) => (
                <Select id={id} value={liabilityType} onChange={(e) => setLiabilityType(e.target.value)}>
                  <option value="loan">Loan</option>
                  <option value="debt">Debt</option>
                  <option value="mortgage">Mortgage</option>
                </Select>
              )}
            </Field>

            <Field label="Liability direction">
              {(id) => (
                <Select
                  id={id}
                  value={liabilityDirection}
                  onChange={(e) => setLiabilityDirection(e.target.value)}
                >
                  <option value="debit">I owe this debt (debit)</option>
                  <option value="credit">I am owed this debt (credit)</option>
                </Select>
              )}
            </Field>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="IBAN">
            {(id) => (
              <Input
                id={id}
                value={iban}
                onChange={(e) => setIban(e.target.value)}
                placeholder="e.g. BH00ABCD0123456789"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="characters"
                spellCheck={false}
              />
            )}
          </Field>
          <Field label="Account number">
            {(id) => (
              <Input
                id={id}
                value={accountNumber}
                onChange={(e) => setAccountNumber(e.target.value)}
                placeholder="e.g. 100200300"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="characters"
                spellCheck={false}
              />
            )}
          </Field>
        </div>

        <div className="flex flex-col gap-2 rounded-xl border border-border bg-surface-2/40 p-3">
          <label className="flex cursor-pointer items-center justify-between gap-3 text-sm font-medium">
            <span>Active account</span>
            <input
              type="checkbox"
              checked={active}
              onChange={(e) => setActive(e.target.checked)}
              className="size-4 cursor-pointer rounded accent-primary"
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-3 text-sm font-medium">
            <span>Include in net worth calculations</span>
            <input
              type="checkbox"
              checked={includeNetWorth}
              onChange={(e) => setIncludeNetWorth(e.target.checked)}
              className="size-4 cursor-pointer rounded accent-primary"
            />
          </label>
        </div>

        <Field label="Notes / description (optional)">
          {(id) => (
            <textarea
              id={id}
              rows={3}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Additional information about this account…"
              autoCorrect="on"
              autoCapitalize="sentences"
              spellCheck={true}
              className="w-full rounded-xl border border-border bg-surface p-3 text-base md:text-sm outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/25"
            />
          )}
        </Field>

        <div className="mt-2 flex items-center justify-end gap-2 border-t border-border pt-4">
          <Button type="button" variant="secondary" onClick={onClose} disabled={isSaving}>
            Cancel
          </Button>
          <Button type="submit" loading={isSaving}>
            Save changes
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}
