import type { drive_v3 } from "googleapis";
import { drive, ROOT_FOLDER_ID } from "./client";
import { createAdminClient } from "@/lib/supabase/admin";

/** The canonical folder tree (from GOOGLE_DRIVE_INTEGRATION.md). */
export const FOLDER_TREE = [
  "Profile_Pictures/Students",
  "Profile_Pictures/Teachers",
  "Profile_Pictures/Parents",
  "Profile_Pictures/Admin",
  "Assignment_Files/Student_Submissions",
  "Assignment_Files/Teacher_Attachments",
  "Recorded_Sessions",
  "Quiz_Files/Quiz_Attachments",
  "Announcements",
  "Teacher_CVs",
  "System_Backups/Database_Backups",
] as const;

/** Holds only ids already checked against Drive by this instance. */
const memoryCache = new Map<string, string>();

const FOLDER_MIME = "application/vnd.google-apps.folder";

/** True for a live folder that the current Drive account can add files to. */
const isWritableFolder = (f: drive_v3.Schema$File) =>
  !f.trashed && f.mimeType === FOLDER_MIME && f.capabilities?.canAddChildren !== false;

/**
 * Checks a cached id. False when Drive says it is gone or not ours; rate
 * limits, auth and network errors throw, so a hiccup never replaces a folder.
 */
async function folderUsable(folderId: string): Promise<boolean> {
  try {
    const { data } = await drive.files.get({
      fileId: folderId,
      fields: "mimeType,trashed,capabilities(canAddChildren)",
    });
    return isWritableFolder(data);
  } catch (e) {
    const x = e as { code?: unknown; status?: unknown; response?: { status?: unknown; data?: { error?: { errors?: { reason?: string }[] } } } };
    const status = Number(x?.response?.status ?? x?.status ?? x?.code);
    const reason = x?.response?.data?.error?.errors?.[0]?.reason ?? "";
    if (status === 404 || (status === 403 && !/ratelimit|limitexceeded/i.test(reason))) return false;
    throw e;
  }
}

/** The OLDEST writable child with this name wins, so every instance converges on one. */
async function findOrCreateChild(
  name: string,
  parentId: string,
): Promise<string> {
  const { data } = await drive.files.list({
    q: `name = '${name.replace(/'/g, "\'")}' and '${parentId}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`,
    fields: "files(id,mimeType,trashed,capabilities(canAddChildren))",
    orderBy: "createdTime",
  });
  const existing = data.files?.find(isWritableFolder)?.id;
  if (existing) return existing;

  const { data: created } = await drive.files.create({
    requestBody: { name, mimeType: FOLDER_MIME, parents: [parentId] },
    fields: "id",
  });
  if (!created.id) throw new Error(`failed to create Drive folder ${name}`);
  return created.id;
}

/**
 * Resolves a logical path like "Profile_Pictures/Students" to a Drive
 * folder ID, creating missing folders. drive_folders is only a cache: its ids
 * can belong to a previous Drive account, so every level is checked against
 * Drive (once per instance) and replaced under the root when unusable.
 */
export async function getOrCreateFolder(folderPath: string): Promise<string> {
  const supabase = createAdminClient();
  let parentId = ROOT_FOLDER_ID;
  let walked = "";
  for (const segment of folderPath.split("/").filter(Boolean)) {
    walked = walked ? `${walked}/${segment}` : segment;
    let id = memoryCache.get(walked);
    if (!id) {
      const { data: row } = await supabase
        .from("drive_folders")
        .select("drive_id")
        .eq("path", walked)
        .maybeSingle();
      const cachedId: string | undefined = row?.drive_id;
      if (cachedId && (await folderUsable(cachedId))) {
        id = cachedId;
      } else {
        id = await findOrCreateChild(segment, parentId);
        const { error } = await supabase
          .from("drive_folders")
          .upsert({ path: walked, drive_id: id }, { onConflict: "path" });
        if (error) throw error;
      }
      memoryCache.set(walked, id);
    }
    parentId = id;
  }
  return parentId;
}

/** Creates the whole canonical tree (idempotent). */
export async function initializeFolderStructure(): Promise<
  Record<string, string>
> {
  const result: Record<string, string> = {};
  for (const folderPath of FOLDER_TREE) {
    result[folderPath] = await getOrCreateFolder(folderPath);
  }
  return result;
}

/** A student's folder could not be found or created. Carries only ids, never tokens. */
export class StudentFolderError extends Error {
  constructor(public studentId: string | number, cause: unknown) {
    super("Student submission folder unavailable", { cause });
  }
}

/** Folder for one student's submissions. */
export async function getStudentSubmissionFolder(studentId: string | number): Promise<string> {
  try {
    return await getOrCreateFolder(`Assignment_Files/Student_Submissions/${studentId}`);
  } catch (e) {
    throw new StudentFolderError(studentId, e);
  }
}
