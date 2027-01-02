import type { Metadata } from "next";
import { Alert, buttonClasses, EmptyState, ErrorState } from "@cicek/ui";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Pagination } from "@/components/Pagination";
import { CatalogFilters } from "@/features/catalog/CatalogFilters";
import { ProductGrid } from "@/features/catalog/ProductCard";
import {
  filtersToQuery,
  hasActiveFilters,
  isPriceRangeInverted,
  outOfRangePage,
  parseProductFilters,
} from "@/features/catalog/search-params";
import { format } from "@/lib/format";
import { getRequestI18n } from "@/lib/i18n/server";
import { load, publicApi } from "@/lib/public-api";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getRequestI18n()).messages.market.catalog.title };
}

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function ProductsPage({ searchParams }: Props) {
  const { messages } = await getRequestI18n();
  const t = messages.market;
  const filters = parseProductFilters(await searchParams);
  const api = publicApi();
  const priceRangeInverted = isPriceRangeInverted(filters);

  const [categories, products] = await Promise.all([
    load(() => api.GET("/api/v1/categories")),
    load(() =>
      api.GET("/api/v1/products", {
        params: {
          query: {
            q: filters.q || undefined,
            categoryId: filters.categoryId || undefined,
            minPrice: filters.minPrice && !priceRangeInverted ? Number(filters.minPrice) : undefined,
            maxPrice: filters.maxPrice && !priceRangeInverted ? Number(filters.maxPrice) : undefined,
            inStock: filters.inStock || undefined,
            sort: filters.sort,
            page: filters.page,
            pageSize: 12,
          },
        },
      }),
    ),
  ]);

  // A page number past the end (stale bookmark, filters narrowed meanwhile) would show an empty grid next to a non-zero count:
  // send the customer to the last page that exists instead.
  if (products.ok && products.data.totalCount > 0 && products.data.items.length === 0 && filters.page > 1) {
    redirect(
      `/products?${filtersToQuery(filters, { page: outOfRangePage(filters.page, products.data.totalPages ?? 1) })}`,
    );
  }

  const filtered = hasActiveFilters(filters);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-bold">{t.catalog.title}</h1>
      <CatalogFilters
        filters={filters}
        categories={categories.ok ? categories.data : []}
        messages={t.catalog}
      />
      {priceRangeInverted ? <Alert tone="info">{t.catalog.priceRangeInvalid}</Alert> : null}
      {!products.ok ? (
        <ErrorState
          title={t.common.loadError}
          reference={products.traceId}
          referenceLabel={t.common.reference}
          action={
            <Link href={`/products?${filtersToQuery(filters)}`} className={buttonClasses("secondary")}>
              {t.catalog.tryAgain}
            </Link>
          }
        />
      ) : products.data.totalCount === 0 ? (
        <EmptyState
          title={t.catalog.noResultsTitle}
          description={filtered ? t.catalog.filteredEmptyDescription : t.catalog.noResultsDescription}
          action={
            filtered ? (
              <Link href="/products" className={buttonClasses("secondary")}>
                {t.catalog.clearFilters}
              </Link>
            ) : undefined
          }
        />
      ) : (
        <>
          <p className="text-sm text-ink-600" aria-live="polite">
            {format(t.catalog.resultCount, { count: products.data.totalCount })}
          </p>
          <ProductGrid products={products.data.items} messages={t} />
          <Pagination
            page={products.data.page}
            totalPages={products.data.totalPages ?? 0}
            hrefFor={(page) => `/products?${filtersToQuery(filters, { page })}`}
            messages={t.common}
          />
        </>
      )}
    </div>
  );
}
