import { useEffect, useState } from "react";
import { churchApiRequest } from "@/lib/churchAuth";
import { longDate } from "@shared/movements";

/** Names the church's movement. Shows nothing for a church without one. */
export function ChurchMovementNotice({ token, isDemo, settings = false }: { token: string | null; isDemo: boolean; settings?: boolean }) {
  const [movement, setMovement] = useState<{ name: string; endsOn: string | null } | null>(null);
  useEffect(() => {
    if (!token || isDemo) return;
    churchApiRequest(token, "GET", "/api/churches/me/movement").then((r) => r.json()).then((j) => setMovement(j.movement)).catch(() => {});
  }, [token, isDemo]);
  if (!movement) return null;
  return (
    <section className={`rounded-lg border bg-muted/40 p-4 text-sm space-y-1 ${settings ? "mb-6" : ""}`} data-testid="church-movement">
      <h2 className="font-semibold">Your movement: {movement.name}</h2>
      <p className="text-muted-foreground leading-relaxed">
        Your church receives its own reports as usual. Combined totals are also added to one overall movement report, without your church's name.
        {movement.endsOn && <> Close your survey by <strong className="text-foreground">{longDate(movement.endsOn)}</strong> to be included.</>}
      </p>
      <p className="text-muted-foreground leading-relaxed">{settings ? "To change this, write to admin@jesusjourney.life." : "Give participants your own church code, not the movement code."}</p>
    </section>
  );
}
