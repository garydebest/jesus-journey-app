// The weekly report: one list for the Monday email, the printed page and the top of Admin.
// Counts and dates only. Survey results and comments never belong here.
export interface WeeklyItem {
  key: string; churchId: string | null; church: string; task: string; why: string;
  /** Who should act. Shown only in the owner's version. */
  who: string;
  /** The app can't see this being done, so the person marks it. */
  canDone: boolean;
}
export interface WeeklyReport {
  today: string; owner: boolean; name: string; churchCount: number;
  now: WeeklyItem[]; calls: WeeklyItem[]; waiting: WeeklyItem[]; upcoming: WeeklyItem[];
  stages: { stage: string; churches: string[] }[];
  money: { item: string; detail: string }[];
}
export const WEEKLY_SECTIONS = [
  { key: "now", title: "Do now", empty: "Nothing needs you right now." },
  { key: "calls", title: "Calls this week", empty: "No calls are booked this week." },
  { key: "waiting", title: "Waiting on the church", empty: "Nothing is waiting on a church." },
  { key: "upcoming", title: "Coming up", empty: "Nothing else is coming up." },
] as const;
export const inProgress = (r: WeeklyReport) => r.stages.reduce((n, s) => n + s.churches.length, 0);
