import { baseEmailTemplate } from "./base-template";
import { p, small } from "./parts";

/**
 * The code a new account confirms its address with. The code leads the
 * subject so it reads straight from the notification, and nothing the
 * visitor typed (name, company) goes into the mail.
 */
export const emailCodeSubject = (code: string) => `${code} is your LinkedGrow code`;

export function emailCodeEmailTemplate({ code, instanceName }: { code: string; instanceName?: string }): string {
  return baseEmailTemplate({
    instanceName,
    preheader: "Enter this code to confirm your email address on LinkedGrow.",
    content: `
${p("Enter this code on LinkedGrow to confirm your email address:")}
${p(`<span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #0F172B;">${code}</span>`)}
${p("The code works once, for the next 15 minutes.")}
${small("If you did not create a LinkedGrow account, you can ignore this email and nothing will happen.")}
`,
  });
}

export function emailCodeEmailText({ code }: { code: string }): string {
  return `Enter this code on LinkedGrow to confirm your email address: ${code}

The code works once, for the next 15 minutes.

If you did not create a LinkedGrow account, you can ignore this email and nothing will happen.`;
}
