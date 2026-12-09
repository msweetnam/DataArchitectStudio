export type ParsedColumn = {
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  isUnique: boolean;
  defaultValue: string | null;
  definition: string;
};

export type ParsedTable = {
  name: string;
  schemaName: string | null;
  definition: string;
  columns: ParsedColumn[];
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
