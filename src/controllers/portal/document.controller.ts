/**
 * Document Centre — the student's side (PRD §5.2).
 */
import type { Request, Response } from 'express';
import { documentService } from '../../services/document.service.js';
import { findStudentByUserId } from '../../models/student.model.js';
import { documentUploadSchema } from '../../validators/document.validator.js';
import {
  DOCUMENT_TYPE_LABELS,
  DOCUMENT_STATUS_LABELS,
  DOCUMENTS_TABS,
  STUDENT_UPLOAD_DOCUMENT_TYPES,
} from '../../config/constants.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { sendStoredFile } from '../../utils/fileResponse.js';
import { buildPageMeta, parsePage } from '../../utils/pagination.js';

export async function index(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  const pageReq = parsePage(req.query, { perPage: 20 });
  const { items: documents, total } = await documentService.listPageForStudent(student.id, {
    issuedByWaylen: false,
    skip: pageReq.skip,
    take: pageReq.take,
  });

  res.render('portal/documents/index', {
    title: 'My uploads',
    layout: 'layouts/portal',
    documents,
    pageMeta: buildPageMeta(pageReq, total),
    statusLabels: DOCUMENT_STATUS_LABELS,
    documentsTabs: DOCUMENTS_TABS,
    uploadableTypes: STUDENT_UPLOAD_DOCUMENT_TYPES.map((type) => ({
      value: type,
      label: DOCUMENT_TYPE_LABELS[type],
    })),
  });
}

export async function checklist(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  const checklist = await documentService.requirementsChecklist(student.id);

  res.render('portal/documents/checklist', {
    title: 'Required documents',
    layout: 'layouts/portal',
    checklist,
    statusLabels: DOCUMENT_STATUS_LABELS,
    documentsTabs: DOCUMENTS_TABS,
  });
}

export async function upload(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  const parsed = documentUploadSchema.safeParse(req.body);
  const missingFile = 'Please choose a file to upload.';
  if (!parsed.success || !req.file) {
    throw new ValidationError(
      parsed.success ? missingFile : 'Please choose which type of document this is.',
      {
        ...(parsed.success ? {} : { type: ['Choose which type of document this is'], ...parsed.error.flatten().fieldErrors }),
        ...(req.file ? {} : { document: [missingFile] }),
      },
    );
  }

  await documentService.uploadForStudent({
    studentProfileId: student.id,
    uploadedById: req.currentUser!.id,
    type: parsed.data.type,
    file: req.file,
    applicationId: parsed.data.applicationId,
  });

  req.flash('success', 'Your document has been uploaded and is now under review.');
  res.redirect('/portal/documents');
}

export async function download(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  // Ownership check before anything is read from storage.
  const owned = await documentService.listForStudent(student.id);
  if (!owned.some((d) => d.id === req.params.id)) {
    throw new NotFoundError('That document could not be found.');
  }

  const file = await documentService.retrieve(req.params.id as string);

  sendStoredFile(res, file);
}

export async function replace(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');
  if (!req.file) throw new ValidationError('Please choose a file to upload.');

  // A correction is a delete-then-upload so the review trail stays clean.
  const existing = await documentService.listForStudent(student.id, { issuedByWaylen: false });
  const target = existing.find((d) => d.id === req.params.id);
  if (!target) throw new NotFoundError('That document could not be found.');

  await documentService.deleteForStudent(target.id, student.id);
  await documentService.uploadForStudent({
    studentProfileId: student.id,
    uploadedById: req.currentUser!.id,
    type: target.type,
    file: req.file,
  });

  req.flash('success', 'Your corrected document has been uploaded and is under review.');
  res.redirect('/portal/documents');
}

export async function destroy(req: Request, res: Response): Promise<void> {
  const student = await findStudentByUserId(req.currentUser!.id);
  if (!student) throw new NotFoundError('We could not find your student profile.');

  await documentService.deleteForStudent(req.params.id as string, student.id);

  req.flash('success', 'That document has been removed.');
  res.redirect('/portal/documents');
}
