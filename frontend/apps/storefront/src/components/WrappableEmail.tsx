import { Fragment } from "react";

/**
 * An email address that wraps at its natural points (after "@", before each ".") instead of in the middle of a word.
 * The text content stays the complete address, so copying, search and assistive technology see it unchanged.
 */
export function WrappableEmail({ value }: { value: string }) {
  const [local = "", domain = ""] = value.split(/@(.*)/s);
  const parts = domain.split(".");
  return (
    <span data-testid="wrappable-email">
      {local}
      {domain ? "@" : ""}
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? (
            <>
              <wbr />.
            </>
          ) : (
            <wbr />
          )}
          {part}
        </Fragment>
      ))}
    </span>
  );
}
