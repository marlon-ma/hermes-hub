import { ChevronDown, Search } from "lucide-react";
import type { ComponentPropsWithoutRef, ReactNode, Ref } from "react";

/** Filled search box. Pass a visible or sr-only label via aria-label / aria-labelledby on the input props. `ref` reaches the input (React 19 ref-as-prop). */
export function SearchField({ size = "md", className = "", wrapperProps, trailing, ...input }: { size?: "sm" | "md"; className?: string; wrapperProps?: ComponentPropsWithoutRef<"div">; /** A clear button or count rendered after the input, inside the field. */ trailing?: ReactNode; ref?: Ref<HTMLInputElement> } & Omit<ComponentPropsWithoutRef<"input">, "size">) {
  return (
    <div className={`ui-search ${className}`.trim()} data-size={size} {...wrapperProps}>
      <Search aria-hidden="true" />
      <input type="search" {...input} />
      {trailing}
    </div>
  );
}

/** Filled select with an inline label ("Workspace  My Saad ▾"). */
export function SelectField({ label, size = "md", className = "", children, ...select }: { label?: ReactNode; size?: "sm" | "md"; className?: string; children: ReactNode } & Omit<ComponentPropsWithoutRef<"select">, "size">) {
  return (
    <label className={`ui-field ${className}`.trim()} data-size={size}>
      {label ? <span className="ui-field-label">{label}</span> : null}
      <select {...select}>{children}</select>
      <ChevronDown aria-hidden="true" className="ui-select-caret" />
    </label>
  );
}

/** Filled text input. */
export function TextField({ size = "md", leading, className = "", invalid, wrapperProps, ...input }: { size?: "sm" | "md"; leading?: ReactNode; className?: string; invalid?: boolean; wrapperProps?: ComponentPropsWithoutRef<"div"> } & Omit<ComponentPropsWithoutRef<"input">, "size">) {
  return (
    <div className={`ui-field ${className}`.trim()} data-size={size} data-invalid={invalid ? "true" : undefined} {...wrapperProps}>
      {leading}
      <input {...input} />
    </div>
  );
}

export function TextAreaField({ className = "", invalid, wrapperProps, ...textarea }: { className?: string; invalid?: boolean; wrapperProps?: ComponentPropsWithoutRef<"div"> } & ComponentPropsWithoutRef<"textarea">) {
  return (
    <div className={`ui-field ${className}`.trim()} data-multiline="true" data-invalid={invalid ? "true" : undefined} {...wrapperProps}>
      <textarea rows={3} {...textarea} />
    </div>
  );
}

/** Label + control + help/error, stacked. */
export function FieldStack({ label, help, error, htmlFor, children, className = "" }: { label: ReactNode; help?: ReactNode; error?: ReactNode; htmlFor?: string; children: ReactNode; className?: string }) {
  return (
    <div className={`ui-field-stack ${className}`.trim()}>
      <label className="ui-label" htmlFor={htmlFor}>{label}</label>
      {children}
      {error ? <span className="ui-field-error" role="alert">{error}</span> : help ? <span className="ui-field-help">{help}</span> : null}
    </div>
  );
}

export function Toolbar({ className = "", children, ...rest }: { className?: string; children: ReactNode } & Omit<ComponentPropsWithoutRef<"div">, "className" | "children">) {
  return <div className={`ui-toolbar ${className}`.trim()} {...rest}>{children}</div>;
}
