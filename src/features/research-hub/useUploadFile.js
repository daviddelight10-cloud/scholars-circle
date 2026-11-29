import { useState } from "react";
import { convertToPdf, imagesToPdf } from "../../lib/convertToPdf";
import { detectFileType } from "../../lib/detectMimeType";
import { PRESET_SUBJECTS } from "./constants";

// Two separate pickers: broad or media-mixed accept lists make many Android
// builds (Transsion/MIUI) open a photos-only sheet with no file browser.
// A document-MIME-only accept forces document handlers (Files/DocumentsUI);
// images get their own image/* input so photos still work. Type validation
// happens in detectFileType() below.
export const DOC_ACCEPT =
  "application/pdf,application/msword," +
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document," +
  "application/vnd.openxmlformats-officedocument.presentationml.presentation," +
  "text/plain";

function stripExt(filename) {
  const idx = filename.lastIndexOf(".");
  return idx > 0 ? filename.substring(0, idx) : filename;
}

// "Lipids_251020_1940" -> "Lipids"; "BIO 111 notes" stays intact
export function humanizeTitle(filename) {
  const base = stripExt(filename).replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();
  if (!base) return stripExt(filename);
  const tokens = base.split(" ");
  while (
    tokens.length > 1 &&
    /^\d+$/.test(tokens[tokens.length - 1]) &&
    (tokens[tokens.length - 1].length >= 4 || /^\d+$/.test(tokens[tokens.length - 2]))
  ) {
    tokens.pop();
  }
  const cleaned = tokens.join(" ").trim() || base;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

const SUBJECT_HINTS = [
  [/anat|dissect|limb|plexus|muscle/i, "Anatomy"],
  [/physio|cardio|renal|neuro/i, "Physiology"],
  [/biochem|lipid|metabol|enzyme|protein|carb|amino/i, "Biochemistry"],
  [/path|histol|tumou?r|disease/i, "Pathology"],
  [/pharm|drug|dosage/i, "Pharmacology"],
  [/micro|bacter|virus|fung|parasit|immun/i, "Microbiology"],
  [/surg|operat/i, "Surgery"],
  [/paed|pediatr|neonat|child/i, "Paediatrics"],
  [/obstet|gynaec|pregnan/i, "Obstetrics & Gynaecology"],
  [/medicine|clinic/i, "Internal Medicine"],
];

export function suggestSubject(text) {
  if (!text) return "";
  for (const [re, s] of SUBJECT_HINTS) if (re.test(text)) return s;
  const lower = text.toLowerCase();
  return PRESET_SUBJECTS.find((s) => s !== "Custom" && lower.includes(s.toLowerCase())) || "";
}

// File intake machinery: pick/convert/merge/materialize. Extracted verbatim
// from the old UploadWizard — do not "improve" the Transsion/Drive handling.
export function useUploadFile() {
  const [file, setFile] = useState(null);
  const [photoFiles, setPhotoFiles] = useState([]);
  const [converting, setConverting] = useState(false);
  const [convertProgress, setConvertProgress] = useState("");
  const [convertError, setConvertError] = useState("");
  const [genError, setGenError] = useState("");
  // Bumped whenever a new file lands so consumers can react (title/tags prefill)
  const [fileVersion, setFileVersion] = useState(0);

  const reset = () => {
    setFile(null);
    setPhotoFiles([]);
    setConverting(false);
    setConvertProgress("");
    setConvertError("");
    setGenError("");
  };

  // Merge a photo list into the staged PDF. Re-run on reorder/remove so the
  // PDF always matches the thumbnail strip order.
  const mergePhotos = async (photos) => {
    setConverting(true);
    setConvertError("");
    setConvertProgress("Converting photos to PDF…");
    try {
      const result = await imagesToPdf(photos, (status) => setConvertProgress(status));
      if (result) {
        const pdfFile = new File([result.pdfBlob], result.fileName, { type: "application/pdf" });
        setFile(pdfFile);
        setFileVersion((v) => v + 1);
      }
    } catch (err) {
      setConvertError(err.message || "Conversion failed");
      setFile(null);
    } finally {
      setConverting(false);
      setConvertProgress("");
    }
  };

  const handleFileSelected = async (f) => {
    if (!f) return;
    if (f.size > 50 * 1024 * 1024) { setGenError("File too large — 50MB max"); return; }
    setGenError("");
    setConvertError("");
    setPhotoFiles([]); // a single file replaces any staged photo merge

    // Show immediate UI feedback before async detection
    setFile(f);
    setConverting(true);
    setConvertProgress("Reading file…");

    const detectedType = await detectFileType(f);
    if (detectedType === "unknown") {
      setConverting(false);
      setConvertProgress("");
      setFile(null);
      setGenError("Unsupported file type. Please upload PDF, DOCX, TXT, PPTX, or an image.");
      return;
    }

    const needsConvert = !["pdf", "doc"].includes(detectedType) && !f.name.toLowerCase().endsWith(".json");

    if (needsConvert) {
      setConvertProgress("Converting to PDF…");
      try {
        const result = await convertToPdf(f, (status) => setConvertProgress(status));
        if (result) {
          const pdfFile = new File([result.pdfBlob], result.fileName, { type: "application/pdf" });
          setFile(pdfFile);
          setConvertProgress("");
        }
      } catch (err) {
        setConvertError(err.message || "Conversion failed — you can still use the original file");
        setFile(f);
      } finally {
        setConverting(false);
        setConvertProgress("");
      }
    } else {
      // Materialize the file into an in-memory Blob before storing it.
      // On some mobile devices, files picked from cloud-backed sources (Google
      // Drive, "Recent" downloads, etc.) return a File/Blob that is lazily
      // streamed from a content provider over the network when actually read.
      // If that happens during the real upload, it surfaces as a generic
      // "network error" even though the actual failure is reading the file
      // locally. Reading it fully here decouples storage from upload.
      try {
        setConvertProgress("Reading file…");
        const buffer = await f.arrayBuffer();
        const materializedFile = new File([buffer], f.name, { type: f.type || "application/octet-stream" });
        setFile(materializedFile);
      } catch (err) {
        setConvertError("Could not read the selected file — please try picking it again");
        setFile(f);
      } finally {
        setConverting(false);
        setConvertProgress("");
      }
    }
    setFileVersion((v) => v + 1);
  };

  const handleFilesSelected = async (fileList) => {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    if (files.length === 1) { setPhotoFiles([]); return handleFileSelected(files[0]); }

    setGenError("");
    setConvertError("");
    if (files.some((f) => f.size > 50 * 1024 * 1024)) { setGenError("File too large — 50MB max per file"); return; }

    // Multi-select is photos-only: merge them into one multi-page PDF.
    setConverting(true);
    setConvertProgress("Checking photos…");
    const types = await Promise.all(files.map((f) => detectFileType(f)));
    if (!types.every((t) => t === "image")) {
      setConverting(false);
      setConvertProgress("");
      setGenError("Multiple selection works for photos only — pick several photos, or one document at a time.");
      return;
    }
    setConverting(false);
    setConvertProgress("");

    setPhotoFiles(files);
    mergePhotos(files);
  };

  // Reorder / remove photos in the merged-PDF strip — re-merges so page order
  // always matches what's shown.
  const movePhoto = (i, dir) => {
    if (converting) return; // let the in-flight merge finish before re-merging
    const j = i + dir;
    if (j < 0 || j >= photoFiles.length) return;
    const next = [...photoFiles];
    [next[i], next[j]] = [next[j], next[i]];
    setPhotoFiles(next);
    mergePhotos(next);
  };

  const removePhoto = (i) => {
    if (converting) return;
    const next = photoFiles.filter((_, idx) => idx !== i);
    setPhotoFiles(next);
    if (!next.length) { setFile(null); return; }
    mergePhotos(next);
  };

  return {
    file, setFile,
    photoFiles, converting, convertProgress, convertError, genError, setGenError,
    fileVersion, reset,
    handleFileSelected, handleFilesSelected, movePhoto, removePhoto,
  };
}
