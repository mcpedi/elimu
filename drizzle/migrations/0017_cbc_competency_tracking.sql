-- CBC competency rubrics, strand/outcome tracking, and dated learner evidence.
CREATE TABLE IF NOT EXISTS "cbcRubrics" (
  "id" serial PRIMARY KEY,
  "schoolId" integer NOT NULL REFERENCES "schools"("id"),
  "classId" integer NOT NULL REFERENCES "schoolClasses"("id"),
  "subjectId" integer NOT NULL REFERENCES "subjects"("id"),
  "academicYearId" integer NOT NULL REFERENCES "academicYears"("id"),
  "termId" integer NOT NULL REFERENCES "terms"("id"),
  "title" varchar(160) NOT NULL,
  "belowDescriptor" text NOT NULL,
  "approachingDescriptor" text NOT NULL,
  "meetingDescriptor" text NOT NULL,
  "exceedingDescriptor" text NOT NULL,
  "createdByUserId" integer NOT NULL REFERENCES "users"("id"),
  "createdAt" timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "cbcStrands" (
  "id" serial PRIMARY KEY,
  "rubricId" integer NOT NULL REFERENCES "cbcRubrics"("id"),
  "strandName" varchar(160) NOT NULL,
  "subStrandName" varchar(160),
  "learningOutcome" text NOT NULL,
  "createdAt" timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "cbcEvidence" (
  "id" serial PRIMARY KEY,
  "strandId" integer NOT NULL REFERENCES "cbcStrands"("id"),
  "studentId" integer NOT NULL REFERENCES "students"("id"),
  "assessedByUserId" integer NOT NULL REFERENCES "users"("id"),
  "performanceLevel" text NOT NULL CHECK ("performanceLevel" IN ('below', 'approaching', 'meeting', 'exceeding')),
  "evidence" text NOT NULL,
  "assessmentDate" date NOT NULL,
  "createdAt" timestamp NOT NULL DEFAULT now(),
  "updatedAt" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "cbc_rubric_school_class_index" ON "cbcRubrics" ("schoolId", "classId");
CREATE INDEX IF NOT EXISTS "cbc_rubric_subject_period_index" ON "cbcRubrics" ("subjectId", "academicYearId", "termId");
CREATE INDEX IF NOT EXISTS "cbc_strand_rubric_index" ON "cbcStrands" ("rubricId");
CREATE UNIQUE INDEX IF NOT EXISTS "cbc_evidence_student_strand_date_unique" ON "cbcEvidence" ("studentId", "strandId", "assessmentDate");
CREATE INDEX IF NOT EXISTS "cbc_evidence_strand_date_index" ON "cbcEvidence" ("strandId", "assessmentDate");
