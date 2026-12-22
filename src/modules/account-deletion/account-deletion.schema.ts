import { z } from 'zod';

export const createAccountDeletionRequestSchema = z.object({
  phone: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v.replace(/\D/g, '').slice(-10) : undefined)),
  email: z.string().trim().email('Invalid email address').optional(),
  reason: z.string().trim().max(1000).optional(),
  source: z
    .enum(['WEB_DELETE_PAGE', 'WORKFORCE_APP', 'CUSTOMER_APP', 'DRIVER_APP'])
    .optional()
    .default('WEB_DELETE_PAGE'),
}).refine((d) => Boolean((d.phone && d.phone.length === 10) || d.email), {
  message: 'Please provide a valid 10-digit registered mobile number or email address',
});

export type CreateAccountDeletionRequestInput = z.infer<typeof createAccountDeletionRequestSchema>;
