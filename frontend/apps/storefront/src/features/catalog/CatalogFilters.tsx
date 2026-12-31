import type { Category } from "@cicek/api-client";
import { buttonClasses, SelectField, TextField } from "@cicek/ui";
import Link from "next/link";
import type { Messages } from "@/lib/i18n/messages";
import { hasActiveFilters, productSorts, type ProductFilters } from "./search-params";

/** Plain GET form: filtering works without client-side JavaScript. */
export function CatalogFilters({
  filters,
  categories,
  messages,
}: {
  filters: ProductFilters;
  categories: Category[];
  messages: Messages["market"]["catalog"];
}) {
  const parents = categories.filter((c) => c.parentId === null);
  return (
    <form
      method="get"
      action="/products"
      className="grid gap-4 rounded-card bg-surface p-4 shadow-card sm:grid-cols-2 lg:grid-cols-6"
    >
      <div className="lg:col-span-2">
        <TextField
          label={messages.searchLabel}
          name="q"
          defaultValue={filters.q}
          placeholder={messages.searchPlaceholder}
          maxLength={100}
        />
      </div>
      <SelectField label={messages.category} name="categoryId" defaultValue={filters.categoryId}>
        <option value="">{messages.allCategories}</option>
        {parents.map((parent) => (
          <optgroup key={parent.id} label={parent.name}>
            <option value={parent.id}>{parent.name}</option>
            {categories
              .filter((c) => c.parentId === parent.id)
              .map((child) => (
                <option key={child.id} value={child.id}>
                  {child.name}
                </option>
              ))}
          </optgroup>
        ))}
      </SelectField>
      <TextField
        label={messages.minPrice}
        name="minPrice"
        defaultValue={filters.minPrice}
        inputMode="decimal"
      />
      <TextField
        label={messages.maxPrice}
        name="maxPrice"
        defaultValue={filters.maxPrice}
        inputMode="decimal"
      />
      <SelectField label={messages.sort} name="sort" defaultValue={filters.sort}>
        {productSorts.map((sort) => (
          <option key={sort} value={sort}>
            {messages.sorts[sort]}
          </option>
        ))}
      </SelectField>
      <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-ink-900 lg:col-span-2">
        <input
          type="checkbox"
          name="inStock"
          value="true"
          defaultChecked={filters.inStock}
          className="size-4"
        />
        {messages.inStockOnly}
      </label>
      <div className="flex flex-wrap items-center gap-3 sm:col-span-2 lg:col-span-4 lg:justify-end">
        {hasActiveFilters(filters) ? (
          <Link href="/products" className={buttonClasses("ghost")}>
            {messages.clearFilters}
          </Link>
        ) : null}
        <button type="submit" className={buttonClasses("primary")}>
          {messages.apply}
        </button>
      </div>
    </form>
  );
}
