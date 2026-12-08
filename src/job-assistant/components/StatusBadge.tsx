import React from 'react';
import { CheckCircle2, Clock, AlertCircle, Bookmark, XCircle, Send } from 'lucide-react';
import type { JobStatus } from '../types.ts';

export function StatusText({ status }: { status: JobStatus | string }) {
  switch (status) {
    case 'Approved':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          <span>Approved</span>
        </span>
      );
    case 'Submitted':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-400">
          <Send className="w-3.5 h-3.5 shrink-0" />
          <span>Submitted</span>
        </span>
      );
    case 'Interview':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-300">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          <span>Interview</span>
        </span>
      );
    case 'Awaiting Approval':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400">
          <Clock className="w-3.5 h-3.5 shrink-0" />
          <span>Awaiting Approval</span>
        </span>
      );
    case 'Matched':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-200">
          <Bookmark className="w-3.5 h-3.5 shrink-0 text-[#FFD985]" />
          <span>Matched</span>
        </span>
      );
    case 'Rejected':
    case 'Withdrawn':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-400">
          <XCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{status}</span>
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-400">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{status}</span>
        </span>
      );
  }
}
