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

const memoryCache = new Map<string, string>();

async function findOrCreateChild(
  name: string,
  parentId: string,
): Promise<string> {
  const { data } = await drive.files.list({
    q: `name = '${name.replace(/'/g, "\\'")}' and '${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: "files(id)",
    pageSize: 1,
  });
  const existing = data.files?.[0]?.id;
  if (existing) return existing;

  const { data: created } = await drive.files.create({
    requestBody: {
      name,
      mimeType: "application/vnd.google-apps.folder",
      parents: [parentId],
    },
    fields: "id",
  });
  if (!created.id) throw new Error(`failed to create Drive folder ${name}`);
  return created.id;
}

/**
 * Resolves a logical path like "Profile_Pictures/Students" to a Drive
 * folder ID, creating missing folders. Caches in memory + drive_folders.
 */
export async function getOrCreateFolder(folderPath: string): Promise<string> {
  const cached = memoryCache.get(folderPath);
  if (cached) return cached;

  const supabase = createAdminClient();
  const { data: row } = await supabase
    .from("drive_folders")
    .select("drive_id")
    .eq("path", folderPath)
    .maybeSingle();
  if (row?.drive_id) {
    memoryCache.set(folderPath, row.drive_id);
    return row.drive_id;
  }

  let parentId = ROOT_FOLDER_ID;
  const segments = folderPath.split("/").filter(Boolean);
  let walked = "";
  for (const segment of segments) {
    walked = walked ? `${walked}/${segment}` : segment;
    const walkedCached = memoryCache.get(walked);
    if (walkedCached) {
      parentId = walkedCached;
      continue;
    }
    parentId = await findOrCreateChild(segment, parentId);
    memoryCache.set(walked, parentId);
    await supabase
      .from("drive_folders")
      .upsert({ path: walked, drive_id: parentId }, { onConflict: "path" });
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

const STUDENT_PARENT_PATH = "Assignment_Files/Student_Submissions";

/** A student's folder could not be found or created. Carries only ids, never tokens. */
export class StudentFolderError extends Error {
  constructor(public studentId: string | number, public folderId: string | null, cause: unknown) {
    super("Student submission folder unavailable", { cause });
  }
}

const driveStatus = (e: unknown) => {
  const x = e as { code?: unknown; status?: unknown; response?: { status?: unknown } };
  return Number(x?.response?.status ?? x?.status ?? x?.code);
};

/** True if the folder exists, is a live folder and this identity can use it. False only on 404/403; other errors throw. */
async function folderUsable(folderId: string): Promise<boolean> {
  try {
    const { data } = await drive.files.get({ fileId: folderId, fields: "id,mimeType,trashed" });
    return !data.trashed && data.mimeType === "application/vnd.google-apps.folder";
  } catch (e) {
    if (driveStatus(e) === 404 || driveStatus(e) === 403) return false;
    throw e;
  }
}

/**
 * Folder for one student's submissions, never My Drive root. The cached id in
 * drive_folders is checked against Drive first (it can belong to a previous
 * Drive account); if unusable, the folder is looked up by name under
 * Student_Submissions and created there if missing, then the cache is updated.
 * Duplicates by name: the OLDEST accessible folder wins, so every instance
 * converges on the same one (a concurrent first upload can still create a
 * duplicate; it is never chosen over an older one afterwards).
 */
export async function getStudentSubmissionFolder(studentId: string | number): Promise<string> {
  const path = `${STUDENT_PARENT_PATH}/${studentId}`;
  let staleId: string | null = null;
  try {
    const supabase = createAdminClient();
    const parentId = await getOrCreateFolder(STUDENT_PARENT_PATH);
    if (!(await folderUsable(parentId))) {
      throw new Error("Student_Submissions parent folder is not accessible");
    }
    const { data: row } = await supabase.from("drive_folders").select("drive_id").eq("path", path).maybeSingle();
    staleId = row?.drive_id ?? null;
    if (staleId && (await folderUsable(staleId))) return staleId;

    const { data } = await drive.files.list({
      q: `name = '${String(studentId)}' and '${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
      fields: "files(id)",
      orderBy: "createdTime",
      pageSize: 1,
    });
    let id = data.files?.[0]?.id;
    if (!id) {
      const { data: created } = await drive.files.create({
        requestBody: { name: String(studentId), mimeType: "application/vnd.google-apps.folder", parents: [parentId] },
        fields: "id",
      });
      id = created.id ?? undefined;
    }
    if (!id) throw new Error("Drive returned no folder id");
    const { error } = await supabase.from("drive_folders").upsert({ path, drive_id: id }, { onConflict: "path" });
    if (error) throw error;
    memoryCache.set(path, id);
    return id;
  } catch (e) {
    throw new StudentFolderError(studentId, staleId, e);
  }
}
