import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buttonClasses } from "./Button";
import { ErrorSummary } from "./ErrorSummary";
import { Alert } from "./Feedback";
import { Badge } from "./Fields";
import { PageHeader } from "./PageHeader";

describe("PageHeader", () => {
  it("renders the page's single h1, an optional description and actions", () => {
    render(
      <PageHeader title="Orders" description="Everything you ordered." actions={<a href="/x">New</a>} />,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Orders" })).toBeInTheDocument();
    expect(screen.getByText("Everything you ordered.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "New" })).toBeInTheDocument();
  });

  it("renders only the title when nothing else is given", () => {
    render(<PageHeader title="Orders" />);
    expect(screen.getAllByRole("heading")).toHaveLength(1);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});

describe("buttonClasses", () => {
  it("gives a link the button presentation of each variant, with the shared focus ring and touch target", () => {
    for (const variant of ["primary", "secondary", "ghost"] as const) {
      const classes = buttonClasses(variant);
      expect(classes).toContain("min-h-11");
      expect(classes).toContain("focus-visible:outline-focus");
    }
    expect(buttonClasses("primary")).toContain("bg-brand-600");
    expect(buttonClasses("secondary")).toContain("bg-surface");
    expect(buttonClasses("primary", "w-full")).toContain("w-full");
  });

  it("is used by a link without nesting a control inside it", () => {
    render(
      <a href="/register" className={buttonClasses()}>
        Register
      </a>,
    );
    const link = screen.getByRole("link", { name: "Register" });
    expect(link.querySelector("button")).toBeNull();
  });
});

describe("Alert warning tone", () => {
  it("is a polite status with its own tone, title and text", () => {
    render(
      <Alert tone="warning" title="Heads up">
        Check the details.
      </Alert>,
    );
    const alert = screen.getByRole("status");
    expect(alert).toHaveTextContent("Heads up");
    expect(alert).toHaveTextContent("Check the details.");
    expect(alert.className).toContain("bg-warning-50");
  });

  it("keeps errors assertive", () => {
    render(<Alert tone="error">Failed</Alert>);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});

describe("Badge warning tone", () => {
  it("uses the semantic warning tokens, not a raw palette colour", () => {
    render(<Badge tone="warning">Pending</Badge>);
    const badge = screen.getByText("Pending");
    expect(badge.className).toContain("bg-warning-50");
    expect(badge.className).not.toMatch(/amber/);
  });
});

describe("ErrorSummary", () => {
  function Form({ signal, errors }: { signal: number; errors: { field: string; message: string }[] }) {
    return (
      <form>
        <input name="email" aria-label="Email" />
        <input name="password" aria-label="Password" />
        <ErrorSummary title="Fix these" items={errors} focusSignal={signal} />
      </form>
    );
  }
  const errors = [
    { field: "email", message: "Enter a valid email." },
    { field: "password", message: "Too short." },
  ];

  it("renders nothing without errors", () => {
    render(<Form signal={1} errors={[]} />);
    expect(screen.queryByText("Fix these")).not.toBeInTheDocument();
  });

  it("lists each message and takes focus once per failed attempt, not while typing", async () => {
    const { rerender } = render(<Form signal={0} errors={errors} />);
    expect(screen.getByText("Fix these").closest("[role=alert]")).not.toHaveFocus(); // not before a first attempt
    rerender(<Form signal={1} errors={errors} />);
    const summary = screen.getByText("Fix these").closest("[role=alert]");
    expect(summary).toHaveFocus();

    screen.getByLabelText("Email").focus();
    rerender(<Form signal={1} errors={[...errors]} />); // same attempt, re-rendered
    expect(screen.getByLabelText("Email")).toHaveFocus();

    rerender(<Form signal={2} errors={errors} />); // the next failed attempt
    expect(screen.getByText("Fix these").closest("[role=alert]")).toHaveFocus();
  });

  it("moves focus to the field of an activated entry", async () => {
    render(<Form signal={1} errors={errors} />);
    await userEvent.click(screen.getByRole("link", { name: "Too short." }));
    expect(screen.getByLabelText("Password")).toHaveFocus();
  });
});
