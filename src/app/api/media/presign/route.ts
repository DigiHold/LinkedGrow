import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { posts, users } from "@/lib/db/schema";
import { and, eq } from "drizzle-orm";
import { hasNoPlan } from "@/lib/plans";
import { rateLimit } from "@/lib/rate-limit";
import { getPresignedUploadUrl, isR2Configured, DIRECT_UPLOAD_UNAVAILABLE } from "@/lib/storage/r2";

const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const ALLOWED_VIDEO_TYPES = ["video/mp4", "video/quicktime"];
const ALLOWED_DOCUMENT_TYPES = ["application/pdf"];
const ALL_ALLOWED_TYPES = [...ALLOWED_IMAGE_TYPES, ...ALLOWED_VIDEO_TYPES, ...ALLOWED_DOCUMENT_TYPES];

const MAX_IMAGE_SIZE = 5 * 1024 * 1024; // 5MB - LinkedIn image limit
const MAX_VIDEO_SIZE = 200 * 1024 * 1024; // 200MB - LinkedIn video limit
const MAX_DOCUMENT_SIZE = 100 * 1024 * 1024; // 100MB - LinkedIn document limit

export async function POST(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (hasNoPlan(session.user)) {
      return NextResponse.json({ error: "Pick a plan to upload files." }, { status: 403 });
    }

    // A presigned URL is an upload the bucket will accept, so it counts as one.
    const uploadLimit = rateLimit(`media-upload:${session.user.id}`, {
      maxRequests: 60,
      windowMs: 60 * 60 * 1000,
    });
    if (!uploadLimit.success) {
      return NextResponse.json(
        { error: "Too many uploads. Try again later." },
        { status: 429 }
      );
    }

    if (!(await isR2Configured())) {
      return NextResponse.json(
        { error: "Storage not configured" },
        { status: 503 }
      );
    }

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, session.user.email))
      .limit(1);

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const body = await request.json();
    const { fileName, contentType, fileSize, postId } = body;

    if (!fileName || !contentType || !fileSize) {
      return NextResponse.json(
        { error: "fileName, contentType, and fileSize are required" },
        { status: 400 }
      );
    }

    if (!ALL_ALLOWED_TYPES.includes(contentType)) {
      return NextResponse.json(
        { error: "Unsupported file type. Allowed: JPG, PNG, GIF, WebP, MP4, MOV, PDF" },
        { status: 400 }
      );
    }

    // Validate file size based on media type
    {
      if (ALLOWED_IMAGE_TYPES.includes(contentType) && fileSize > MAX_IMAGE_SIZE) {
        return NextResponse.json(
          { error: "Image must be less than 5MB (LinkedIn limit)" },
          { status: 400 }
        );
      }
      if (ALLOWED_VIDEO_TYPES.includes(contentType) && fileSize > MAX_VIDEO_SIZE) {
        return NextResponse.json(
          { error: "Video must be less than 200MB (LinkedIn limit)" },
          { status: 400 }
        );
      }
      if (ALLOWED_DOCUMENT_TYPES.includes(contentType) && fileSize > MAX_DOCUMENT_SIZE) {
        return NextResponse.json(
          { error: "Document must be less than 100MB (LinkedIn limit)" },
          { status: 400 }
        );
      }
    }

    // The post id becomes a folder in the storage key, so it is the id of a post
    // this user owns or nothing. A scanner sent "../../../probe" here on
    // 2026-12-20; the media route already checked ownership, this one did not.
    let ownedPostId: string | undefined;
    if (postId !== undefined && postId !== null && postId !== "") {
      if (typeof postId !== "string" || postId.length > 64) {
        return NextResponse.json({ error: "Post not found" }, { status: 404 });
      }
      const [post] = await db
        .select({ id: posts.id })
        .from(posts)
        .where(and(eq(posts.id, postId), eq(posts.userId, user.id)))
        .limit(1);
      if (!post) {
        return NextResponse.json({ error: "Post not found" }, { status: 404 });
      }
      ownedPostId = post.id;
    }

    let presigned: { uploadUrl: string; key: string; publicUrl: string };
    try {
      presigned = await getPresignedUploadUrl({
        fileName,
        contentType,
        userId: user.id,
        postId: ownedPostId,
      });
    } catch (error) {
      if (error instanceof Error && error.message === DIRECT_UPLOAD_UNAVAILABLE) {
        return NextResponse.json(
          { error: "Direct upload is not available on this storage. Use the standard upload." },
          { status: 400 }
        );
      }
      throw error;
    }

    return NextResponse.json(presigned);
  } catch (error) {
return NextResponse.json(
      { error: "Failed to generate upload URL" },
      { status: 500 }
    );
  }
}
