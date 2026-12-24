"use client";

import { cn } from "@cicek/ui";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { isActivePath } from "@/lib/nav";

/**
 * A navigation link that marks the current page for assistive technology (`aria-current="page"`) and shows it with more than
 * colour (weight and a tint). `exact` limits the match to the link's own path, for section roots such as `/admin`.
 */
export function NavLink({
  href,
  exact = false,
  className,
  children,
}: {
  href: string;
  exact?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const current = isActivePath(pathname, href, exact);
  return (
    <Link
      href={href}
      aria-current={current ? "page" : undefined}
      className={cn(
        "inline-flex min-h-11 w-full items-center rounded-control px-3 py-2 hover:bg-ink-100 md:w-auto",
        "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
        current && "bg-brand-50 font-semibold text-brand-900",
        className,
      )}
    >
      {children}
    </Link>
  );
}
