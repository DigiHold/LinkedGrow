/**
 * Storage keys, with no driver or database in sight so they can be tested alone.
 *
 * A key is users/<userId>/posts/<postId>/<file> or users/<userId>/uploads/<file>.
 * The post id reaches here from request bodies, and on 2026-12-20 a scanner
 * sent "../../../probe" and its encoded forms through the presign route. R2
 * stores those as flat names, but the local disk driver resolves them, so
 * "../../<other user>/uploads" would have landed in someone else's folder.
 * Post ids are nanoid or UUID strings, so anything else is refused here.
 */

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

export function isStorageKeySegment(value: string): boolean {
  return SEGMENT.test(value);
}

/** A unique key for a user's file: under the post when there is one, under uploads otherwise. */
export function generateStorageKey(userId: string, fileName: string, postId?: string): string {
  if (postId && !isStorageKeySegment(postId)) {
    throw new Error("Invalid post id for a storage key");
  }

  const timestamp = Date.now();
  const random = Math.random().toString(36).substring(2, 8);
  const sanitizedName = fileName.replace(/[^a-zA-Z0-9.-]/g, "_").substring(0, 50);

  if (postId) {
    return `users/${userId}/posts/${postId}/${timestamp}-${random}-${sanitizedName}`;
  }
  return `users/${userId}/uploads/${timestamp}-${random}-${sanitizedName}`;
}
