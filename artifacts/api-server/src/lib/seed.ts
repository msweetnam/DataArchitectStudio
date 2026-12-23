import { and, eq, notExists, sql } from "drizzle-orm";
import { db, modelsTable, diagramsTable, architectJobsTable, entitiesTable } from "@workspace/db";
import { seedTargets } from "./targetPacks";
import { readSource, chunksOf } from "./sources/read";
import { addSource } from "./sources/store";
import { logger } from "./logger";
import { seedSourcesSample } from "./design/sample";
import { convertLogicalModelsToSources } from "./design/convert";

export const RETAIL_ORDERS_FILE = "retail_orders_schema.sql";
export const SAMPLE_DDL = `
CREATE TABLE Customer (
  CustomerId INTEGER NOT NULL PRIMARY KEY,
  Email VARCHAR(255) NOT NULL UNIQUE,
  FullName VARCHAR(200) NOT NULL,
  Segment VARCHAR(30),
  CreatedAt TIMESTAMP NOT NULL
);
COMMENT ON TABLE Customer IS 'A person or organization that buys from us';

CREATE TABLE Address (
  AddressId INTEGER NOT NULL PRIMARY KEY,
  CustomerId INTEGER NOT NULL REFERENCES Customer(CustomerId),
  Line1 VARCHAR(200) NOT NULL,
  City VARCHAR(100) NOT NULL,
  Region VARCHAR(100),
  PostalCode VARCHAR(20),
  CountryCode CHAR(2) NOT NULL
);

CREATE TABLE ProductCategory (
  CategoryId INTEGER NOT NULL PRIMARY KEY,
  Name VARCHAR(100) NOT NULL
);

CREATE TABLE Product (
  ProductId INTEGER NOT NULL PRIMARY KEY,
  Sku VARCHAR(40) NOT NULL UNIQUE,
  Name VARCHAR(200) NOT NULL,
  CategoryId INTEGER NOT NULL REFERENCES ProductCategory(CategoryId),
  ListPrice FLOAT NOT NULL,
  Discontinued BOOLEAN NOT NULL DEFAULT false
);
COMMENT ON COLUMN Product.ListPrice IS 'Current catalog price';

CREATE TABLE SalesOrder (
  OrderId INTEGER NOT NULL PRIMARY KEY,
  CustomerId INTEGER NOT NULL REFERENCES Customer(CustomerId),
  ShipToAddressId INTEGER REFERENCES Address(AddressId),
  OrderDate DATE NOT NULL,
  Status VARCHAR(20) NOT NULL,
  OrderTotal DECIMAL(12,2) NOT NULL
);

CREATE TABLE OrderLine (
  OrderId INTEGER NOT NULL,
  LineNumber INTEGER NOT NULL,
  ProductId INTEGER NOT NULL,
  Quantity INTEGER NOT NULL,
  UnitPrice DECIMAL(12,2) NOT NULL,
  Discount DECIMAL(5,4),
  PRIMARY KEY (OrderId, LineNumber),
  FOREIGN KEY (OrderId) REFERENCES SalesOrder(OrderId),
  FOREIGN KEY (ProductId) REFERENCES Product(ProductId)
);
COMMENT ON TABLE OrderLine IS 'One product on an order';
`;

export async function seed(): Promise<void> {
  await seedTargets();

  // The job runner resumes after seeding. A queued step may wait for provider
  // capacity, so its diagram must stay busy even before the first step starts.
  const noRunner = (kind: "conversion" | "update") => notExists(
    db.select({ id: architectJobsTable.id }).from(architectJobsTable).where(and(
      eq(architectJobsTable.diagramId, diagramsTable.id),
      eq(architectJobsTable.kind, kind),
      eq(architectJobsTable.status, "running"),
    )),
  );
  // A restart between the diagram status write and job creation leaves no
  // runner. Preserve any existing tables and leave saved job steps available.
  await db.update(diagramsTable).set({
    status: sql`case when exists (select 1 from ${entitiesTable} where ${entitiesTable.diagramId} = ${diagramsTable.id}) then 'ready' else 'cancelled' end`,
    statusMessage: "The build stopped during a server restart. Any completed tables are still in the diagram.",
  }).where(and(eq(diagramsTable.status, "converting"), noRunner("conversion")));
  await db.update(diagramsTable).set({
    status: "ready", statusMessage: "The update stopped during a server restart. Changes not yet applied remain out of sync.",
  }).where(and(eq(diagramsTable.status, "updating"), noRunner("update")));

  const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(modelsTable);
  await seedSourcesSample();
  if (count === 0) await seedRetailOrders();
  // Logical models are designed from sources now: a logical model with no design (made the old way) becomes a source.
  await convertLogicalModelsToSources();
}

/** The Retail Orders sample: its order-management schema as a DDL source, ready for "Generate logical model". */
async function seedRetailOrders(): Promise<void> {
  const [m] = await db
    .insert(modelsTable)
    .values({
      name: "Retail Orders (sample)",
      description: "A small order-management system to try the flow with: its schema (customers, products, orders and order lines) is the source. Generate the logical model, then a physical model per platform.",
      sourceType: "sources",
    })
    .returning();
  await db.insert(diagramsTable).values({ modelId: m!.id, kind: "logical", name: "Logical Model" });
  const buf = Buffer.from(SAMPLE_DDL);
  await addSource(m!.id, RETAIL_ORDERS_FILE, await readSource({ fileName: RETAIL_ORDERS_FILE, chunks: chunksOf(buf), totalBytes: buf.length, keepSamples: true }));
  logger.info({ modelId: m!.id }, "Seeded sample model");
}
