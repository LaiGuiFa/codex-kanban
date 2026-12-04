export interface ContentEvidence {
  id: string
  version: string
  capturedAt: number
  files: number
  excluded: number
  partial: boolean
  overflow?: boolean
}

export function validContentEvidence(value: unknown): value is ContentEvidence {
  if (!value || typeof value !== 'object') return false
  const ref = value as ContentEvidence
  return typeof ref.id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(ref.id) &&
    typeof ref.version === 'string' && /^[a-f0-9]{64}$/.test(ref.version) && Number.isFinite(ref.capturedAt) && ref.capturedAt >= 0 &&
    Number.isSafeInteger(ref.files) && ref.files >= 0 && ref.files <= 500 && Number.isSafeInteger(ref.excluded) && ref.excluded >= 0 && ref.excluded <= 500 &&
    typeof ref.partial === 'boolean' && (ref.overflow === undefined || typeof ref.overflow === 'boolean')
}

export interface EvidenceCheck {
  state: 'matching' | 'changed' | 'unavailable'
  checkedAt: number
  reason: string
}

export interface EvidenceRound {
  runId: string
  startedAt: number
  start?: ContentEvidence
  end?: ContentEvidence
  finishedAt?: number
  outcome?: string
  unavailable?: string
}

export interface TaskEvidenceSummary {
  revision: string
  initial?: ContentEvidence
  initialUnavailable?: string
  rounds: EvidenceRound[]
  policy: string
}

export interface EvidenceComparison {
  version: string
  before: ContentEvidence
  after: ContentEvidence
  beforeBranch: string
  afterBranch: string
  beforeHead: string | null
  afterHead: string | null
  files: { path: string; change: 'added' | 'modified' | 'deleted' | 'unavailable' }[]
  limitations: string[]
}
