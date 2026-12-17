import { z } from 'zod';

export const reviewInputSchema = z.object({
  pullRequestNumber: z.number().int().positive(),
});

export const reviewFindingInputSchema = z.object({
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive().nullable().optional(),
}).refine((value) => value.endLine === undefined || value.endLine === null || value.endLine >= value.startLine, {
  path: ['endLine'],
  message: 'endLine must be greater than or equal to startLine',
});
