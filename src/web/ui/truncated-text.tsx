import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { isClipped } from "../use-clipped-title.ts";

/** One line of text that ends with an ellipsis where it has no room. Only then does the whole text show under the pointer. */
export function TruncatedText({ className, ...props }: Omit<React.ComponentProps<"span">, "title" | "onPointerEnter">) {
  return (
    <span
      {...props}
      className={cn("t-cut", className)}
      // Measured when it is needed, so a long list does not watch the width of every name.
      onPointerEnter={({ currentTarget }) => {
        if (isClipped(currentTarget)) currentTarget.title = currentTarget.textContent;
        else currentTarget.removeAttribute("title");
      }}
    />
  );
}
