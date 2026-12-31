// Reuse the monochrome mark shipped with the Workbench.
import logo from "../../../plugins/rsi-experiment-workbench/icon.svg";

export function RsiApiMark({ className = "h-8 w-8" }: { className?: string }) {
  return <img src={logo} alt="" className={`${className} brightness-0 dark:invert`} />;
}
