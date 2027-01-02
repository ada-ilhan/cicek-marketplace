"use client";

import type { Category } from "@cicek/api-client";
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  PageHeader,
  SelectField,
  Spinner,
  TextField,
} from "@cicek/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { DataTable } from "@/components/DataTable";
import { errorMessage } from "@/features/cart/api";
import { bffFetch } from "@/lib/bff-client";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { useSingleFlight } from "@/lib/use-single-flight";
import { adminKeys, useAdminCategories } from "./api";
import { parseSortOrder } from "./sort-order";

export function AdminCategories() {
  const { messages } = useI18n();
  const t = messages.admin.categories;
  const categories = useAdminCategories();
  const [editing, setEditing] = useState<Category | null>(null);
  // Confirmation of a saved edit: shown after the editor closed, until the next edit starts.
  const [editSaved, setEditSaved] = useState(false);

  if (categories.isPending) return <Spinner label={messages.market.common.loading} />;
  if (categories.isError) {
    return (
      <ErrorState
        title={messages.market.common.loadError}
        onRetry={() => void categories.refetch()}
        retryLabel={messages.market.common.retry}
      />
    );
  }

  const all = categories.data;
  const parents = all.filter((c) => c.parentId === null);
  const nameOf = (id: string | null | undefined) => all.find((c) => c.id === id)?.name ?? t.topLevel;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t.title} description={t.hint} className="mb-0" />

      {all.length === 0 ? (
        <EmptyState title={t.none} />
      ) : (
        <DataTable
          caption={t.title}
          rows={all}
          rowKey={(category) => category.id}
          columns={[
            {
              key: "name",
              header: t.name,
              primary: true,
              cell: (category) => (
                <span className={`font-medium ${category.parentId ? "md:pl-4" : ""}`}>{category.name}</span>
              ),
            },
            {
              key: "parent",
              header: t.parent,
              cell: (category) => (category.parentId ? nameOf(category.parentId) : t.topLevel),
            },
            { key: "sort", header: t.sortOrder, align: "right", cell: (category) => category.sortOrder },
            {
              key: "status",
              header: messages.market.orders.status,
              cell: (category) => (
                <Badge tone={category.isActive ? "success" : "neutral"}>
                  {category.isActive ? t.active : t.inactive}
                </Badge>
              ),
            },
            {
              key: "edit",
              header: t.edit,
              srOnlyHeader: true,
              align: "right",
              cell: (category) => (
                <Button
                  variant="ghost"
                  aria-label={`${t.edit}: ${category.name}`}
                  onClick={() => {
                    setEditSaved(false);
                    setEditing(category);
                  }}
                >
                  {t.edit}
                </Button>
              ),
            },
          ]}
        />
      )}

      {editSaved && !editing ? <Alert tone="success">{t.saved}</Alert> : null}
      {editing ? (
        <CategoryEditor
          key={editing.id}
          category={editing}
          onDone={(saved) => {
            setEditSaved(saved);
            setEditing(null);
          }}
        />
      ) : (
        <CategoryCreator parents={parents} />
      )}
    </div>
  );
}

function CategoryCreator({ parents }: { parents: Category[] }) {
  const { messages } = useI18n();
  const t = messages.admin.categories;
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const [sortOrder, setSortOrder] = useState("0");
  const [nameError, setNameError] = useState<string | null>(null);
  const [sortError, setSortError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const guard = useSingleFlight();
  const create = useMutation({
    networkMode: "always", // a consequential action fails at once when offline; it is never queued to fire later
    mutationFn: () =>
      bffFetch<Category>("/api/bff/v1/admin/categories", {
        method: "POST",
        body: { name: name.trim(), parentId: parentId || null, sortOrder: parseSortOrder(sortOrder) ?? 0 },
      }),
    // The typed values are only cleared once the server confirmed the category; a failure keeps them for a second try.
    onSuccess: async () => {
      setName("");
      setSaved(true);
      await queryClient.invalidateQueries({ queryKey: adminKeys.categories });
    },
    onSettled: guard.release,
  });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSaved(false);
    // Both fields are checked together, so every problem is shown at once.
    const missingName = !name.trim();
    const badOrder = parseSortOrder(sortOrder) === null;
    setNameError(missingName ? messages.market.checkout.errors.required : null);
    setSortError(badOrder ? t.sortOrderInvalid : null);
    if (missingName || badOrder) return;
    guard.run(() => create.mutate());
  }

  return (
    <Card>
      <h2 className="mb-3 text-lg font-semibold">{t.add}</h2>
      <form onSubmit={onSubmit} noValidate className="grid gap-4 sm:grid-cols-4">
        <div className="sm:col-span-2">
          <TextField
            label={t.name}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={100}
            required
            errors={nameError ? [nameError] : undefined}
          />
        </div>
        <SelectField label={t.parent} value={parentId} onChange={(e) => setParentId(e.target.value)}>
          <option value="">{t.topLevel}</option>
          {parents.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </SelectField>
        <TextField
          label={t.sortOrder}
          type="number"
          min={0}
          max={10000}
          value={sortOrder}
          errors={sortError ? [sortError] : undefined}
          onChange={(e) => setSortOrder(e.target.value)}
        />
        <div className="sm:col-span-4">
          <Button type="submit" loading={create.isPending}>
            {t.add}
          </Button>
        </div>
      </form>
      {saved ? (
        <div className="mt-3">
          <Alert tone="success">{t.saved}</Alert>
        </div>
      ) : null}
      {create.isError ? (
        <div className="mt-3">
          <Alert tone="error">{errorMessage(create.error, messages.market)}</Alert>
        </div>
      ) : null}
    </Card>
  );
}

function CategoryEditor({ category, onDone }: { category: Category; onDone: (saved: boolean) => void }) {
  const { messages } = useI18n();
  const t = messages.admin.categories;
  const queryClient = useQueryClient();
  const [name, setName] = useState(category.name);
  const [sortOrder, setSortOrder] = useState(String(category.sortOrder));
  const [isActive, setIsActive] = useState(category.isActive);
  const [sortError, setSortError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const guard = useSingleFlight();
  const save = useMutation({
    networkMode: "always", // a consequential action fails at once when offline; it is never queued to fire later
    mutationFn: () =>
      bffFetch<Category>(`/api/bff/v1/admin/categories/${category.id}`, {
        method: "PUT",
        body: { name: name.trim(), sortOrder: parseSortOrder(sortOrder) ?? 0, isActive },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: adminKeys.categories });
      onDone(true);
    },
    // A refusal (e.g. the category changed meanwhile) reloads the list; the typed values stay in the editor.
    onError: () => void queryClient.invalidateQueries({ queryKey: adminKeys.categories }),
    onSettled: guard.release,
  });

  return (
    <Card>
      <h2 className="mb-3 text-lg font-semibold">
        {t.edit}: {category.name}
      </h2>
      <form
        noValidate
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          // Both fields are checked together, in the application language (never the browser's own validation bubbles).
          const missingName = !name.trim();
          const badOrder = parseSortOrder(sortOrder) === null;
          setNameError(missingName ? messages.market.checkout.errors.required : null);
          setSortError(badOrder ? t.sortOrderInvalid : null);
          if (missingName || badOrder) return;
          guard.run(() => save.mutate());
        }}
        className="grid gap-4 sm:grid-cols-4"
      >
        <div className="sm:col-span-2">
          <TextField
            label={t.name}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={100}
            required
            errors={nameError ? [nameError] : undefined}
          />
        </div>
        <TextField
          label={t.sortOrder}
          type="number"
          min={0}
          max={10000}
          value={sortOrder}
          errors={sortError ? [sortError] : undefined}
          onChange={(e) => setSortOrder(e.target.value)}
        />
        <label className="flex items-center gap-2 self-end pb-2 text-sm font-medium">
          <input
            type="checkbox"
            checked={isActive}
            onChange={(e) => setIsActive(e.target.checked)}
            className="size-4"
          />
          {t.active}
        </label>
        <div className="flex gap-3 sm:col-span-4">
          <Button type="submit" loading={save.isPending}>
            {t.save}
          </Button>
          <Button variant="secondary" onClick={() => onDone(false)}>
            {messages.market.common.cancel}
          </Button>
        </div>
      </form>
      {save.isError ? (
        <div className="mt-3">
          <Alert tone="error">{errorMessage(save.error, messages.market)}</Alert>
        </div>
      ) : null}
    </Card>
  );
}
