import type { DevelopmentScope } from './types';

export type ReviewTarget = {
  scope: DevelopmentScope;
  targetKey: string;
  id: string;
  head: string;
  base: string;
  chatId: string;
  modelSelection: string;
};

export type ReviewFinding = {
  severity: 'high' | 'medium' | 'low';
  path: string;
  line: number;
  reason: string;
  suggestion: string;
  evidence: string;
};

export type PullReviewReport = {
  head: string;
  base: string;
  model: string;
  at: number;
  reviewedFiles: number;
  partial: boolean;
  omittedFindings: number;
  summary: string;
  findings: ReviewFinding[];
};
