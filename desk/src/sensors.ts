import type { SensorReport } from "./types";

/** Status is always derived from Bridge's normalized observations, never the model. */
export type SensorStatus = SensorReport["status"];
export type SensorObservation = {
  id: string;
  label: string;
  selectionToken: string;
  afterMessageId: string | null;
  startedAt: string;
  state: "running" | "complete" | "failed";
  reports: SensorReport[];
  error?: string;
};

export function overallSensorStatus(reports: SensorReport[]): SensorStatus {
  if (reports.some((report) => report.status === "red")) return "red";
  if (reports.some((report) => report.status === "amber")) return "amber";
  return "green";
}

export function sensorStatusText(status: SensorStatus): string {
  return status === "green" ? "Healthy" : status === "amber" ? "Warning" : "Critical";
}

export function sensorCopyText(reports: SensorReport[]): string {
  return reports.map((report) =>
    [`${report.label} · ${sensorStatusText(report.status)}`, report.summary,
      ...report.checks.map((check) => `${check.name}: ${sensorStatusText(check.status)} — ${check.message}`)].join("\n"),
  ).join("\n\n");
}
