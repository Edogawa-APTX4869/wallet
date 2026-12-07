"use client";

import { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Button, Field, Input, ModalSheet } from "@/components/ui";

export function ConfirmSheet({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel = "Delete",
  cancelLabel = "Cancel",
  confirmVariant = "danger",
  loading = false,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmVariant?: "danger" | "primary";
  loading?: boolean;
}) {
  return (
    <ModalSheet open={open} onClose={onClose} title={title} maxWidth="max-w-md">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!loading) onConfirm();
        }}
        className="space-y-4"
      >
        {description && (
          <div className="flex items-start gap-3">
            {confirmVariant === "danger" && (
              <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-danger-soft text-danger">
                <AlertTriangle className="size-4.5" aria-hidden />
              </span>
            )}
            <div className="text-sm leading-relaxed text-muted">{description}</div>
          </div>
        )}
        <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
          <Button type="button" variant="secondary" onClick={onClose} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button
            type="submit"
            variant={confirmVariant}
            loading={loading}
            autoFocus
          >
            {confirmLabel}
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}

export function PromptSheet({
  open,
  onClose,
  onSubmit,
  title,
  description,
  label,
  placeholder,
  initialValue = "",
  submitLabel = "Save",
  cancelLabel = "Cancel",
  loading = false,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (value: string) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  label: string;
  placeholder?: string;
  initialValue?: string;
  submitLabel?: string;
  cancelLabel?: string;
  loading?: boolean;
}) {
  const [value, setValue] = useState(initialValue);
  const [prevOpen, setPrevOpen] = useState(open);

  if (open && !prevOpen) {
    setPrevOpen(true);
    setValue(initialValue);
  } else if (!open && prevOpen) {
    setPrevOpen(false);
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    e.stopPropagation();
    const trimmed = value.trim();
    if (!trimmed) return;
    onSubmit(trimmed);
  }

  return (
    <ModalSheet open={open} onClose={onClose} title={title} maxWidth="max-w-md">
      <form onSubmit={handleSubmit} className="space-y-4">
        {description && <p className="text-sm text-muted">{description}</p>}
        <Field label={label}>
          {(id) => (
            <Input
              id={id}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={placeholder}
              autoFocus
            />
          )}
        </Field>
        <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
          <Button type="button" variant="secondary" onClick={onClose} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button type="submit" disabled={!value.trim() || loading} loading={loading}>
            {submitLabel}
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}
