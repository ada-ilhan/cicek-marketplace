import { render } from "@testing-library/react";
import { WrappableEmail } from "./WrappableEmail";

describe("WrappableEmail", () => {
  it("keeps the complete address as its text while offering natural break points", () => {
    const { container } = render(<WrappableEmail value="s5.applicant.shop@example.com" />);
    expect(container.textContent).toBe("s5.applicant.shop@example.com");
    expect(container.querySelectorAll("wbr").length).toBeGreaterThanOrEqual(2);
  });

  it("renders a value without an at sign unchanged", () => {
    const { container } = render(<WrappableEmail value="not-an-email" />);
    expect(container.textContent).toBe("not-an-email");
  });
});
