import { filtersToQuery, hasActiveFilters, parseProductFilters } from "./search-params";

describe("catalogue query parameters", () => {
  it("keeps valid values", () => {
    const filters = parseProductFilters({
      q: "gül",
      categoryId: "0199d6a0-0000-7000-8000-000000000011",
      minPrice: "10.50",
      sort: "PriceAscending",
      page: "2",
      inStock: "true",
    });

    expect(filters).toMatchObject({
      q: "gül",
      minPrice: "10.50",
      sort: "PriceAscending",
      page: 2,
      inStock: true,
    });
    expect(filtersToQuery(filters, { page: 1 })).toBe(
      "q=g%C3%BCl&categoryId=0199d6a0-0000-7000-8000-000000000011&minPrice=10.50&inStock=true&sort=PriceAscending",
    );
  });

  it("drops invalid values instead of forwarding them", () => {
    const filters = parseProductFilters({ categoryId: "1 OR 1=1", minPrice: "-5", sort: "Evil", page: "-3" });

    expect(filters).toMatchObject({ categoryId: "", minPrice: "", sort: "Newest", page: 1 });
  });
});

describe("hasActiveFilters", () => {
  it("is false for the default view and for a page number alone", () => {
    expect(hasActiveFilters(parseProductFilters({}))).toBe(false);
    expect(hasActiveFilters(parseProductFilters({ page: "3" }))).toBe(false);
  });

  it("is true for every narrowing filter and for a non-default sort", () => {
    for (const params of [
      { q: "rose" },
      { categoryId: "0199d6a0-0000-7000-8000-000000000011" },
      { minPrice: "5" },
      { maxPrice: "50" },
      { inStock: "true" },
      { sort: "Name" },
    ]) {
      expect(hasActiveFilters(parseProductFilters(params))).toBe(true);
    }
  });

  it("ignores invalid values, which are dropped by the parser", () => {
    expect(
      hasActiveFilters(parseProductFilters({ minPrice: "abc", categoryId: "nope", sort: "Bogus" })),
    ).toBe(false);
  });
});
