import type { Page } from "patchright";
import { log } from "../logger.ts";
import { dwell, scrollHuman } from "../browser/human.ts";
import { storeAvatar, slugFrom } from "./profile.ts";

/**
 * Everything worth knowing about one person, read off their profile.
 *
 * Until now a lead was whatever fitted on a search card: a name, a headline and
 * a thumbnail. That is enough to queue somebody and nowhere near enough to
 * decide whether they are worth writing to, or to write to them about anything
 * specific. Nicolas asked for the rest on 2026-07-31: the bio, the posts, the
 * photo, the name, so the score means something.
 *
 * **Anchored on `componentkey`.** Every class on a LinkedIn profile is now a
 * content hash (`e0ce24f6`, `_1f7cdc35`) that changes without notice, so there
 * is nothing to aim at. The renderer does tag each card with a `componentkey`,
 * and the useful half of those values ends in a readable name:
 *
 *   com.linkedin.sdui.profile.card.ref<urn>Topcard    name, headline, location
 *   com.linkedin.sdui.profile.card.ref<urn>About      the bio
 *   com.linkedin.sdui.profile.card.ref<slug>Activity  followers and recent posts
 *   topcard-logo-image-referencekey                   the photo
 *   ProfileVerificationTriggerRef-<slug>              the name on its own
 *
 * The prefix is a per-member URN, so everything here matches on the suffix.
 *
 * **A profile visit is not free.** It is a real page load from the account's own
 * address, and the person can see it in "who viewed your profile". Nothing calls
 * this for every lead: it is for the ones already scored well enough to be worth
 * the visit.
 */

export interface LeadProfile {
  profileId: string;
  profileUrl: string;
  fullName: string | null;
  firstName: string | null;
  headline: string | null;
  location: string | null;
  /** 1st, 2nd, 3rd. Absent when LinkedIn does not print one. */
  degree: string | null;
  /** The About section, which is where people say what they actually do. */
  about: string | null;
  followers: number | null;
  /** The opening of each recent post, newest first. */
  recentPosts: string[];
  avatarUrl: string | null;
}

/** Fixed labels of the card, which are neither a headline nor a place. */
const CARD_NOISE =
  /^(contact info|see contact info|add profile section|add section|open to|enhance profile|resources|message|more|follow|connect|pending|\d[\d,.\s]*(followers|connections|abonnés|relations))/i;

/**
 * The headline, the place and the degree, out of the lines of the top card.
 *
 * The card reads name, pronouns, degree, headline, place, contact link, and any
 * of them can be missing. Counting lines from the name took "She/Her" for the
 * headline and the headline for the place, so 4 of the first 6 people of an
 * agent were closed on 2026-12-26 as people whose country LinkedIn does not say.
 * The degree and the contact link are the two fixed points: pronouns only ever
 * sit before the first, and the place is what stands right before the second.
 */
export function readTopcard(
  lines: string[],
  name: string,
  contact = ""
): { headline: string | null; location: string | null; degree: string | null } {
  const at = lines.indexOf(name);
  if (at < 0) return { headline: null, location: null, degree: null };

  const isDot = (line: string): boolean => /^[·•]$/.test(line);
  let from = at + 1;
  let degree: string | null = null;
  for (let i = at + 1; i < Math.min(at + 5, lines.length); i++) {
    const found = /^(?:[·•]\s*)?(\d\p{L}{0,3})\+?$/u.exec(lines[i] as string);
    if (!found) continue;
    degree = (found[1] ?? "").toLowerCase();
    from = i + 1;
    break;
  }
  // No degree on the card: the pronouns are then the line right under the name.
  if (!degree && /^\p{L}{1,5}(\/\p{L}{1,5}){1,2}$/u.test(lines[from] ?? "")) from += 1;

  const link = contact ? lines.indexOf(contact, from) : -1;
  const until = link >= 0 ? link : Math.min(at + 9, lines.length);
  const written = lines
    .slice(from, until)
    .filter((line) => !isDot(line) && !CARD_NOISE.test(line) && !/^\(.*\)$/.test(line));

  if (link >= 0) {
    // With the link in sight nothing has to be guessed, and a card with one line has no headline or no
    // place: a place is what LinkedIn always prints, so the one line is the place.
    const location = written.length > 0 ? (written[written.length - 1] as string) : null;
    return { headline: written.length > 1 ? (written[0] as string) : null, location, degree };
  }
  const headline = written.find((line) => line.length <= 220) ?? null;
  const location =
    written
      .slice(headline ? written.indexOf(headline) + 1 : 0)
      .find((line) => line.length <= 100 && !/[.!?]$/.test(line)) ?? null;
  return { headline, location, degree };
}

/**
 * Reads one profile. Returns null only when the page did not load as a profile.
 *
 * Every field is independently optional. A profile with no About section is
 * normal, and losing the whole read because one card is missing would be worse
 * than a partial answer.
 */
export async function readLeadProfile(
  page: Page,
  profileUrl: string
): Promise<LeadProfile | null> {
  await page.goto(profileUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForSelector("main", { timeout: 25_000 }).catch(() => {});
  await dwell(1800, 3200);
  // The About and Activity cards are rendered as they come into view, so a page
  // that is never scrolled reports a person with no bio and no posts. Scrolling
  // is also what a human does before deciding anything about somebody.
  await scrollHuman(page).catch(() => {});
  await dwell(1200, 2400);

  const landed = page.url().split("?")[0] ?? "";
  const profileId = slugFrom(landed);
  if (!profileId) {
    log("that profile did not load", { profileUrl });
    return null;
  }

  const read = await page.evaluate(() => {
    const bySuffix = (suffix: string): HTMLElement | null =>
      document.querySelector(`[componentkey$="${suffix}"]`) as HTMLElement | null;

    const linesOf = (el: HTMLElement | null): string[] =>
      (el?.innerText ?? "")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);

    const topcard = bySuffix("Topcard");

    // Name, from the component built around it, with the page title as the
    // cross-check. A profile has no h1 anywhere any more.
    const name =
      (
        document.querySelector(
          '[componentkey^="ProfileVerificationTriggerRef-"]'
        ) as HTMLElement | null
      )?.innerText?.trim() ||
      // Only a verified member has that component. The card's own heading is next, and the page title
      // last, without the count of unread notifications LinkedIn writes in front of it.
      (topcard?.querySelector("h1, h2") as HTMLElement | null)?.innerText?.trim() ||
      (document.title.split("|")[0] ?? "").replace(/^\(\d+\+?\)\s*/, "").trim();

    const top = linesOf(topcard);
    const contact =
      (topcard?.querySelector('a[href*="contact-info"]') as HTMLElement | null)?.innerText?.trim() ?? "";

    // The bio. Its own card, minus the "About" heading LinkedIn prints inside it.
    const aboutCard = bySuffix("About");
    let about: string | null = null;
    if (aboutCard) {
      const body = linesOf(aboutCard).filter(
        (l) => !/^(about|à propos|infos)$/i.test(l) && !/^…see more$/i.test(l)
      );
      const joined = body.join("\n").trim();
      if (joined) about = joined.slice(0, 4000);
    }

    // Followers and the recent posts share the Activity card.
    const activity = bySuffix("Activity");
    const activityLines = linesOf(activity);
    let followers: number | null = null;
    for (const line of activityLines) {
      const m = /^([\d.,\s]+)\s*(followers|abonnés)/i.exec(line);
      if (m) {
        const n = parseInt((m[1] ?? "").replace(/[^\d]/g, ""), 10);
        if (Number.isFinite(n)) followers = n;
        break;
      }
    }

    /**
     * The recent posts, from the pill LinkedIn renders under Activity.
     *
     * Taken as whole text blocks rather than per element, because each post is
     * a nest of divs with hashed classes and the only reliable boundary is the
     * repeated author line at the top of each one.
     */
    const postsPill = document.querySelector(
      '[componentkey$="activity_posts_pillContent"]'
    ) as HTMLElement | null;
    const recentPosts: string[] = [];
    const rawPosts = (postsPill ?? activity)?.innerText ?? "";
    if (rawPosts && name) {
      // Each post begins with the author's name. Split on it and keep the body.
      for (const chunk of rawPosts.split(new RegExp(`(?=${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[•·])`))) {
        const body = chunk
          .split("\n")
          .map((l) => l.trim())
          .filter(
            (l) =>
              l &&
              l !== name &&
              !/^(•|·|\d+[hdwmy]|\d+ (hours?|days?|weeks?|months?|years?) ago|edited|…see more|like|comment|repost|send|activity|posts|comments|videos|images|newsletter)$/i.test(
                l
              ) &&
              !/^\d[\d,.\s]*(followers|abonnés|reactions?|comments?)$/i.test(l)
          )
          .join(" ")
          .trim();
        // Each chunk still opens with the author's own byline: the connection
        // degree, their headline, then the age of the post. The post itself
        // starts after that age marker, which is the one part of the preamble
        // with a shape rather than a wording.
        const started = /\b\d+\s*(h|d|w|mo|y|hours?|days?|weeks?|months?|years?)\b\s*[•·]?\s*/i.exec(
          body
        );
        const text = started
          ? body.slice((started.index ?? 0) + started[0].length).trim()
          : body;
        if (text.length > 40) recentPosts.push(text.slice(0, 700));
        if (recentPosts.length >= 5) break;
      }
    }

    // The photo, at the widest size offered rather than the 100x100 in src.
    const widest = (img: HTMLImageElement): string => {
      const best = (img.getAttribute("srcset") ?? "")
        .split(",")
        .map((part) => part.trim().split(/\s+/))
        .map(([url, size]) => ({ url: url ?? "", w: parseInt(size ?? "0", 10) || 0 }))
        .filter((c) => c.url)
        .sort((a, b) => b.w - a.w)[0];
      return best?.url || img.src;
    };
    const holder = document.querySelector(
      '[componentkey="topcard-logo-image-referencekey"]'
    );
    const img = holder?.querySelector("img") as HTMLImageElement | null;
    const photo = img?.src ? widest(img) : "";

    return { name, top, contact, about, followers, recentPosts, photo };
  });

  const fullName = read.name || null;
  const card = readTopcard(read.top, read.name, read.contact);
  return {
    profileId,
    profileUrl: `https://www.linkedin.com/in/${profileId}/`,
    fullName,
    firstName: fullName ? (fullName.split(/\s+/)[0] ?? null) : null,
    headline: card.headline,
    location: card.location,
    degree: card.degree,
    about: read.about || null,
    followers: read.followers ?? null,
    recentPosts: read.recentPosts ?? [],
    // Into our own bucket, because LinkedIn's photo URLs are signed and expire
    // within days. A linked one works in the demo and is broken by the time
    // anybody looks at the lead again.
    avatarUrl: read.photo ? await storeAvatar(page, read.photo, `linkedin/leads/${profileId}`) : null,
  };
}
