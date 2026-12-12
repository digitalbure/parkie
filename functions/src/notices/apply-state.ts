import type { NoticeState } from "../domain/notice-state";
import type { NoticeRecord } from "../enforcement/types";

/**
 * The stored notice with a state-machine result applied. Fields the machine drops (`disputedAt` once a dispute is
 * decided) must go too, which a plain spread of the old record over the new state would not do.
 */
export function withState(notice: NoticeRecord, state: NoticeState): NoticeRecord {
  const next: NoticeRecord = { ...notice, ...state };
  if (state.disputedAt === undefined) delete next.disputedAt;
  return next;
}
