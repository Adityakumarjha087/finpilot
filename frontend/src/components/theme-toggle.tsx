import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/lib/theme";

export function ThemeToggle() {
  const { resolved, toggle } = useTheme();
  const next = resolved === "dark" ? "light" : "dark";
  return (
    <Button
      variant="outline"
      size="icon"
      onClick={toggle}
      aria-label={`Switch to ${next} mode`}
      title={`Switch to ${next} mode`}
      data-testid="theme-toggle"
      className="rounded-full transition-[background-color,color,transform] hover:-translate-y-0.5 active:translate-y-0 motion-reduce:transform-none"
    >
      {resolved === "dark" ? <Sun className="text-amber-300" aria-hidden /> : <Moon className="text-primary" aria-hidden />}
    </Button>
  );
}
