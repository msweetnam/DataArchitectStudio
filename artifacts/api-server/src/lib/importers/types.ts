export type ParsedColumn = {
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  isUnique: boolean;
  defaultValue: string | null;
  definition: string;
  checkExpression?: string | null;
  allowedValues?: string[];
};

export type ParsedConstraint = {
  name: string | null;
  kind: "ak" | "ie" | "check";
  columns: string[];
  expression?: string | null;
};

export type ParsedTable = {
  name: string;
  schemaName: string | null;
  definition: string;
  columns: ParsedColumn[];
  constraints?: ParsedConstraint[];
};

export type ParsedRelationship = {
  name: string | null;
  parentTable: string; // may be schema-qualified "schema.table" or bare
  childTable: string;
  parentColumns: string[]; // empty = use parent PK
  childColumns: string[];
  identifying?: boolean;
  cardinality?: string;
};

export type ParsedModel = {
  tables: ParsedTable[];
  relationships: ParsedRelationship[];
  warnings: string[];
};
