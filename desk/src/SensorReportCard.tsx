import { useState } from "react";
import type { SensorReport } from "./types";
import { overallSensorStatus, sensorCopyText, sensorStatusText, type SensorObservation, type SensorStatus } from "./sensors";

const symbols: Record<SensorStatus, string> = { green: "✓", amber: "!", red: "×" };

function Status({ status, summary = false }: { status: SensorStatus; summary?: boolean }) {
  return <span className={`sensor-status sensor-status-${status} ${summary ? "sensor-overall-status" : ""}`}>
    <span className="sensor-status-symbol" aria-hidden="true">{symbols[status]}</span>
    {sensorStatusText(status)}
  </span>;
}

function Report({ report }: { report: SensorReport }) {
  return <section className="sensor-report" aria-label={report.label}>
    <div className="sensor-report-heading">
      <div className="sensor-report-title">
        <span className={`sensor-report-dot sensor-dot-${report.status}`} aria-hidden="true" />
        <h4>{report.label}</h4>
      </div>
      <Status status={report.status} />
    </div>
    <p className="sensor-report-summary">{report.summary}</p>
    <ul className="sensor-checks">
      {report.checks.map((check, index) => <li className="sensor-check" key={`${check.name}-${index}`}>
        <span className={`sensor-check-mark sensor-check-${check.status}`} role="img" aria-label={sensorStatusText(check.status)}>{symbols[check.status]}</span>
        <div className="sensor-check-copy">
          <strong>{check.name}</strong>
          <p>{check.message}</p>
        </div>
        {check.value !== undefined && <span className="sensor-check-value">{check.value}</span>}
      </li>)}
    </ul>
  </section>;
}

/** Native, accessible rendering for Bridge-owned sensor reports. Never adds ACP transcript turns. */
export function SensorReportCard({ observation, onRetry }: { observation: SensorObservation; onRetry: (token: string) => void }) {
  const [copied, setCopied] = useState(false);
  const reports = observation.reports;
  const status = overallSensorStatus(reports);
  const warningCount = reports.flatMap((report) => report.checks).filter((check) => check.status === "amber").length;
  const criticalCount = reports.flatMap((report) => report.checks).filter((check) => check.status === "red").length;
  const time = new Date(reports[0]?.timestamp || observation.startedAt);
  const safeTime = Number.isNaN(time.getTime()) ? new Date(observation.startedAt) : time;
  const dateLabel = safeTime.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

  const copy = async () => {
    if (!navigator.clipboard?.writeText) return;
    try { await navigator.clipboard.writeText(sensorCopyText(reports)); setCopied(true); }
    catch { setCopied(false); }
  };

  return <article className="message sensor-conversation-entry" aria-label="Sensor report">
    <div className="sensor-card">
      <header className="sensor-card-header">
        <div>
          <div className="sensor-eyebrow"><span className="sensor-eyebrow-icon" aria-hidden="true">◉</span> Workspace sensors</div>
          <h3>{observation.label}</h3>
          <time dateTime={safeTime.toISOString()}>{dateLabel}</time>
        </div>
        {observation.state === "complete" && <Status status={status} summary />}
      </header>
      {observation.state === "running" && <p className="sensor-progress" role="status"><span className="loading-dot" /> Running read-only checks…</p>}
      {observation.state === "failed" && <div className="sensor-error" role="alert">
        <strong>Sensor check unavailable</strong>
        <p>{observation.error || "The workspace could not complete this check."}</p>
        <button className="text-action" type="button" onClick={() => onRetry(observation.selectionToken)}>Retry check</button>
      </div>}
      {observation.state === "complete" && <>
        {criticalCount > 0 || warningCount > 0 ? <p className="sensor-insights">{criticalCount > 0 ? `${criticalCount} critical` : ""}{criticalCount > 0 && warningCount > 0 ? " · " : ""}{warningCount > 0 ? `${warningCount} warning` : ""} {criticalCount + warningCount === 1 ? "check" : "checks"} require attention.</p> : <p className="sensor-insights">No issues reported by these checks.</p>}
        <div className="sensor-report-list">{reports.map((report, index) => <Report report={report} key={`${report.sensorId}-${index}`} />)}</div>
        <div className="sensor-card-footer">
          <span>For your reference · not added to agent context</span>
          <button type="button" className="sensor-copy" onClick={() => void copy()} aria-label="Copy sensor report">{copied ? "Copied" : "Copy report"}</button>
        </div>
      </>}
    </div>
  </article>;
}
