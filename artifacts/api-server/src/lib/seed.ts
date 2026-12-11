import { eq, sql } from "drizzle-orm";
import { db, modelsTable, diagramsTable, changesTable } from "@workspace/db";
import { seedTargets } from "./targetPacks";
import { parseDdl } from "./importers/ddl";
import { persistGraph } from "./persist";
import { runLint } from "./lint";
import { logger } from "./logger";
import { seedSourcesSample } from "./design/sample";
import { convertLogicalModelsToSources } from "./design/convert";

const SAMPLE_DDL = `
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

  // Conversions run in-process; any left "converting" were interrupted by a restart.
  await db
    .update(diagramsTable)
    .set({ status: "failed", statusMessage: "The conversion was interrupted by a server restart. Delete this diagram and try again." })
    .where(eq(diagramsTable.status, "converting"));

  const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(modelsTable);
  await seedSourcesSample();
  if (count === 0) await seedRetailOrders();
  // Logical models are designed from sources now: a logical model with no design (made the old way, or the sample above) becomes a source.
  await convertLogicalModelsToSources();
}

async function seedRetailOrders(): Promise<void> {
  const parsed = parseDdl(SAMPLE_DDL);
  const [m] = await db
    .insert(modelsTable)
    .values({
      name: "Retail Orders (sample)",
      description: "A small order-management model to try the tool with: customers, products, orders and order lines.",
      sourceType: "ddl",
    })
    .returning();
  const [d] = await db.insert(diagramsTable).values({ modelId: m!.id, kind: "logical", name: "Logical Model" }).returning();
  const r = await persistGraph(d!.id, parsed.tables, parsed.relationships);
  await db.insert(changesTable).values({
    diagramId: d!.id,
    actor: "import",
    action: "create",
    objectType: "diagram",
    objectId: d!.id,
    objectName: d!.name,
    summary: `Imported ${r.entityCount} entities and ${r.relationshipCount} relationships from sample DDL`,
    reviewed: true,
  });
  await runLint(d!, null);
  logger.info({ modelId: m!.id }, "Seeded sample model");
}
