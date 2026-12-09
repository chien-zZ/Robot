import React from 'react';
import { HISTORY_MILESTONES } from './showcase-data.js';

export function HistoryTimeline() {
  return (
    <section className="showcase-section is-history" aria-labelledby="showcase-history-heading">
      <header className="history-header">
        <h2 id="showcase-history-heading" className="history-heading">修复历史</h2>
        <p className="history-subtitle">按日期记录在对话里能直接感受到的新能力和修复。</p>
      </header>
      <ol className="history-timeline">
        {HISTORY_MILESTONES.map(entry => (
          <li key={entry.id} className="history-item">
            <div className="history-date-col">
              <time className="history-date mono" dateTime={entry.date}>{entry.date}</time>
            </div>
            <div className="history-track" aria-hidden="true">
              <span className="history-dot" />
            </div>
            <article className="history-card">
              <h3 className="history-title">{entry.title}</h3>
              {entry.points ? (
                <ul className="history-points">
                  {entry.points.map(point => <li key={point}>{point}</li>)}
                </ul>
              ) : (
                <p className="history-detail">{entry.detail}</p>
              )}
            </article>
          </li>
        ))}
      </ol>
    </section>
  );
}
