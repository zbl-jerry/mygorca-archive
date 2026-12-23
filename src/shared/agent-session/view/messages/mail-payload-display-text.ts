import { isRuntimePathAbsolute } from '../../../file-access/cross-platform-path'

export const WORKER_REPORT_PATH_FENCE = 'report-path'

/** Orca's instructions to the receiving agent travel as the payload; they are not for people. */
function isAgentRequestPayload(payload: string): boolean {
  if (!payload.startsWith('{"botRequest":')) {
    return false
  }
  try {
    JSON.parse(payload)
    return true
  } catch {
    return false
  }
}

export function mailPayloadDisplayText(payload: string, workerReport = false): string | null {
  if (isAgentRequestPayload(payload)) {
    return null
  }
  if (workerReport) {
    const report = workerReportPayload(payload)
    if (report) {
      const [path, details] = report
      return `${fencedText(path, WORKER_REPORT_PATH_FENCE)}\n\n${fencedText(details)}`
    }
  }
  return fencedText(payload)
}

function workerReportPayload(payload: string): [path: string, details: string] | null {
  try {
    const report: unknown = JSON.parse(payload)
    if (
      report &&
      typeof report === 'object' &&
      'outcome' in report &&
      report.outcome === 'succeeded' &&
      'reportPath' in report &&
      typeof report.reportPath === 'string' &&
      report.reportPath.length <= 4096 &&
      isRuntimePathAbsolute(report.reportPath) &&
      !/\p{Cc}/u.test(report.reportPath)
    ) {
      const { reportPath, ...details } = report
      return [reportPath, JSON.stringify(details)]
    }
  } catch {
    return null
  }
  return null
}

function fencedText(payload: string, language = ''): string {
  let length = 3
  for (const match of payload.matchAll(/`+/g)) {
    length = Math.max(length, match[0].length + 1)
  }
  const fence = '`'.repeat(length)
  return `${fence}${language}\n${payload}\n${fence}`
}
