import { LoaderCircle } from "lucide-react";

/** Route-group loading boundary: every hub tab paints this instantly on
 *  navigation instead of freezing on the previous page while the next one's
 *  server data resolves. The pages are fully dynamic (per-user, no static
 *  shell), so without this boundary a tab switch shows nothing at all until
 *  the slowest await finishes. */
export default function HubLoading() {
  return (
    <div className="page hub-loading" role="status" aria-live="polite" aria-label="Loading page">
      <div className="hub-loading-label"><LoaderCircle aria-hidden="true" className="spin" size={15} /><span>Loading page…</span></div>
      <div className="hub-loading-skeleton" aria-hidden="true">
        <div className="hub-loading-eyebrow" />
        <div className="hub-loading-title" />
        <div className="hub-loading-description" />
        <div className="hub-loading-toolbar" />
        <div className="hub-loading-rows">
          {[0, 1, 2, 3].map((row) => <div className="hub-loading-row" key={row}><span /><span /><span /></div>)}
        </div>
      </div>
    </div>
  );
}
