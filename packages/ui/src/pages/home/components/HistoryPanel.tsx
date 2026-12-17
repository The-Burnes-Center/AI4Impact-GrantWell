import React from "react";

import { MAX_RECENTLY_VIEWED, formatLastViewed } from "../../../common/helpers/recently-viewed-nofos";
import type { RecentlyViewedItem } from "../../../common/api-client/user-profile-client";

interface HistoryPanelProps {
  recentlyViewedNOFOs: RecentlyViewedItem[];
  onSelect: (href: string, nofo: RecentlyViewedItem) => void;
}

const HistoryPanel = React.memo(function HistoryPanel({
  recentlyViewedNOFOs,
  onSelect,
}: HistoryPanelProps) {
  return (
  <div className="history-panel">
    <h2 className="history-panel__heading">
      Recently viewed grants
    </h2>
    {recentlyViewedNOFOs.length > 0 ? (
      recentlyViewedNOFOs.slice(0, MAX_RECENTLY_VIEWED).map((nofo, index) => (
        <button
          key={index}
          className="history-card"
          onClick={() =>
            onSelect(
              `/requirements/${encodeURIComponent(nofo.value)}`,
              nofo
            )
          }
          aria-label={`View ${nofo.label}`}
        >
          <span className="history-card__name">{nofo.label}</span>
          <div className="history-card__date">
            <span>Last viewed: {formatLastViewed(nofo.lastViewed)}</span>
          </div>
        </button>
      ))
    ) : (
      <p className="history-panel__empty">
        You haven&apos;t viewed any grants recently.
      </p>
    )}
  </div>
  );
});

export default HistoryPanel;
