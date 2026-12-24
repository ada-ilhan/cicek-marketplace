import { render, screen } from "@testing-library/react";
import { getMessages } from "@/lib/i18n/messages";
import { CatalogFilters } from "./CatalogFilters";
import { parseProductFilters } from "./search-params";

const t = getMessages("en").market.catalog;

describe("CatalogFilters", () => {
  it("offers no reset action on the default view", () => {
    render(<CatalogFilters filters={parseProductFilters({})} categories={[]} messages={t} />);
    expect(screen.queryByRole("link", { name: t.clearFilters })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.apply })).toBeInTheDocument();
  });

  it("offers a reset action that returns to the unfiltered catalogue when a filter is applied", () => {
    render(
      <CatalogFilters
        filters={parseProductFilters({ q: "rose", inStock: "true" })}
        categories={[]}
        messages={t}
      />,
    );
    expect(screen.getByRole("link", { name: t.clearFilters })).toHaveAttribute("href", "/products");
  });

  it("keeps the search term and the stock filter in the form so they survive a reload", () => {
    render(
      <CatalogFilters
        filters={parseProductFilters({ q: "rose", inStock: "true" })}
        categories={[]}
        messages={t}
      />,
    );
    expect(screen.getByRole("textbox", { name: new RegExp(t.searchLabel) })).toHaveValue("rose");
    expect(screen.getByRole("checkbox", { name: t.inStockOnly })).toBeChecked();
  });
});
