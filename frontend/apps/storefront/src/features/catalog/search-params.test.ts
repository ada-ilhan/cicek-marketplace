import {
  filtersToQuery,
  hasActiveFilters,
  isPriceRangeInverted,
  outOfRangePage,
  parseProductFilters,
} from "./search-params";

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

describe("outOfRangePage", () => {
  it("jumps straight to the last page instead of walking back one page per redirect", () => {
    expect(outOfRangePage(50, 3)).toBe(3);
    expect(outOfRangePage(4, 3)).toBe(3);
  });

  it("steps back one page when the page is in range but empty, and never reaches zero", () => {
    expect(outOfRangePage(3, 3)).toBe(2);
    expect(outOfRangePage(2, 0)).toBe(1);
    expect(outOfRangePage(1, 0)).toBe(1);
  });

  it("always returns a lower page than a page past the end, so a redirect cannot loop", () => {
    for (let page = 2; page < 60; page++) expect(outOfRangePage(page, 3)).toBeLessThan(page);
  });
});

describe("isPriceRangeInverted", () => {
  it.each([
    ["50", "10", true],
    ["10", "50", false],
    ["10", "10", false],
    ["", "10", false],
    ["10", "", false],
    ["9", "10.50", false],
    ["100", "99.99", true],
  ])("min %j, max %j -> %j", (minPrice, maxPrice, expected) =>
    expect(isPriceRangeInverted({ minPrice, maxPrice })).toBe(expected),
  );
});
