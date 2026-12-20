import { Search, X } from "../ui/icons.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";

export function SearchField({
  inputProps,
  label,
  value,
  onChange,
  tone = "default",
  className,
}: {
  inputProps?: Pick<React.ComponentPropsWithRef<"input">, "ref" | "onKeyDown" | "onCompositionStart" | "onCompositionEnd" | "maxLength">;
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** list: the list search field. */
  tone?: "default" | "list";
  className?: string;
}) {
  return (
    <div
      data-slot="search-field"
      className={cn(
        "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-pill border border-transparent pr-1 pl-3 transition-[border-color,box-shadow] focus-within:field-focus pointer-coarse:h-auto",
        tone === "list" ? "bg-list-field" : "bg-slot-bg",
        className,
      )}
    >
      <Search className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      <Input
        {...inputProps}
        type="search"
        aria-label={label}
        placeholder="Search"
        className="type-row h-full min-w-0 flex-1 border-0 bg-transparent px-0 focus:border-0 focus:shadow-none pointer-coarse:h-11"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {value.trim() !== "" && (
        <Button variant="ghost" size="icon-xs" className="shrink-0" aria-label="Clear search" onClick={() => onChange("")}>
          <X aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
