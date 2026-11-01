export const BUILDER_ID_SERVICE_PROFILE_ARN = "arn:aws:codewhisperer:us-east-1:638616132270:profile/AAAACCCCXXXX";

export const KIRO_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type KiroEffort = (typeof KIRO_EFFORTS)[number];

export const API_ID = "kiro-codewhisperer-stream";
export const AWS_REGION = /^[a-z]{2}(?:-gov)?-[a-z]+-\d$/;
// Machine, conversation, and response IDs Kiro accepts in headers and payloads.
export const KIRO_ID = /^[A-Za-z0-9._:-]{1,256}$/;
// Kiro IDE identity sent on IDE-shaped requests.
export const IDE_VERSION = "1.1.70";
export const IDE_PLATFORM = "ua/2.1 os/win32#10.0.26200 lang/js md/nodejs#24.18.0";
