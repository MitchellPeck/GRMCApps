export type FetchFn = typeof fetch;

/** Times are wall-clock "YYYY-MM-DD HH:MM" in the configured timezone. */
export interface BreezeEvent {
  instanceId: string; seriesId: string; calendarId: string; name: string;
  startLocal: string; endLocal: string | null; allDay: boolean; locationIds: string[];
}
export interface BreezeForm { formId: string; name: string; slug: string; createdOn: string }
export interface PcoInstance {
  id: string; eventId: string; calendarId: string; name: string;
  startLocal: string; allDay: boolean; url: string;
}
export interface PcoSignup { id: string; name: string; url: string }
export interface PcoCalendar { id: string; name: string }
/** What the helper remembers about a Breeze event when it was sent or linked. */
export interface EventSnapshot { name: string; startLocal: string; endLocal: string | null; allDay: boolean; location: string }
