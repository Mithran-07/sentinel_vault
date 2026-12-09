import type { ReactNode } from "react";

export function ScreenHeading({ title, description, action }: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="screen-heading">
      <div className="min-w-0">
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
