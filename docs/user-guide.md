# Data Architect Studio: user guide

This guide explains how to use Data Architect Studio, screen by screen. It describes version 1.23.0. The version number shows in the browser tab and at the bottom of the left rail.

For how the app is built, see the [architecture document](architecture.md).

## Contents

1. [What the app does](#1-what-the-app-does)
2. [Words used in this guide](#2-words-used-in-this-guide)
3. [Before you start: connect an AI provider](#3-before-you-start-connect-an-ai-provider)
4. [Finding your way around](#4-finding-your-way-around)
5. [Quick start: from files to DDL](#5-quick-start-from-files-to-ddl)
6. [The Workspace page](#6-the-workspace-page)
7. [Creating a model](#7-creating-a-model)
8. [The model page](#8-the-model-page)
9. [Sources](#9-sources)
10. [Demand](#10-demand)
11. [Generating the logical model](#11-generating-the-logical-model)
12. [The Design page](#12-the-design-page)
13. [Your own changes to the logical model](#13-your-own-changes-to-the-logical-model)
14. [The diagram workbench](#14-the-diagram-workbench)
15. [Physical models](#15-physical-models)
16. [Compare and merge](#16-compare-and-merge)
17. [Architects and their knowledge packs](#17-architects-and-their-knowledge-packs)
18. [Long-running work](#18-long-running-work)
19. [Your data and the AI](#19-your-data-and-the-ai)
20. [File types and limits](#20-file-types-and-limits)
21. [Troubleshooting](#21-troubleshooting)

## 1. What the app does

Data Architect Studio helps you design data models from evidence.

1. You add **sources**: files that show what data exists.
2. You add **demand**: files that show how the data is used.
3. An AI architect designs a **logical model** from both, in the design style you choose.
4. You review and edit the logical model.
5. A platform architect turns it into a **physical model** for PostgreSQL, Microsoft Fabric, Amazon Redshift, Amazon Athena or Amazon EMR.
6. You export DDL, Spark SQL or PySpark code.

You stay in control throughout. Anything the app works out on its own is marked, so you can confirm or correct it. Calls the architect makes without asking are listed as assumptions you can reverse. Every change to a model, yours or the architect's, can be undone.

The app has one user and no sign-in.

## 2. Words used in this guide

| Word | Meaning |
|---|---|
| Model | One design project. It holds sources, demand, one logical model, any number of physical models, and views. |
| Source | A file that shows what data exists, such as a CSV extract, an Excel workbook, a DDL script, JSON or XML. |
| Demand | A file that shows how data is used, such as analyst SQL, a report export, a Tableau or Power BI report, or a requirements document. |
| Demand item | One thing the demand asks for: a measure, attribute, filter, grain, join or KPI. |
| Logical model | The design before any platform is chosen. Its tables are called entities. |
| Physical model | The logical model implemented for one platform. |
| Architect | The AI, working with a knowledge pack for one job. Logical architects design logical models, one per design style. Platform architects build physical models, one per platform. |
| Design style | The shape of the logical model: star schema, OLTP, lakehouse, data lake, time series, document or key-value. |
| Lineage | Where a designed table or column comes from: source tables, joins, filters, source fields, and the demand it serves. |
| Assumption | A call the architect made without asking you. |
| Finding | A problem or suggestion attached to the model. |
| Submodel | A part of one diagram with its own layout. Submodels can be nested. |
| View | A named collection of tables from one model, with its own layout. A table can be in many views. |
| Domain | A reusable column definition, such as an email address type with its rules. |
| Medallion | A lake design in three layers: bronze (raw), silver (cleaned) and gold (ready to use). |
| Version | A saved copy of a diagram that you can go back to. |
| Job | A long piece of AI work run in steps. |

## 3. Before you start: connect an AI provider

Most design work needs an AI provider. Set one up first.

1. Click **AI provider** in the left rail (the sliders icon).
2. Pick a provider:
   1. **Built-in (Replit AI)** needs no key. It uses the hosting platform's AI credits.
   2. **Anthropic** needs your Anthropic API key.
   3. **OpenAI** needs your OpenAI API key. Set a base URL to use Azure OpenAI or a compatible gateway.
   4. **AWS Bedrock** needs an AWS region, an access key id and a secret access key. Use a Bedrock model id or inference profile id that is enabled in your region.
3. Choose a **Model**. Click one of the suggestions under the field, or type a model id.
4. Enter the credentials. For a stored key the field shows its last four characters. Leave it empty to keep the stored key.
5. Click **Save**.
6. Click **Test connection**. It uses the saved settings and shows the reply time, or the error.

The status at the top of the page says **configured** or **not configured**.

Things to know:

- Keys are write-only. The app never shows them again, apart from the last four characters.
- Switching to another provider drops the stored key.
- **Base URL** is optional. For Anthropic and OpenAI it is the address of a gateway or compatible service. For AWS Bedrock it is a runtime endpoint you trust, such as a private endpoint. Do not add the model or operation path. Leave it blank to use the provider's normal address, which for Bedrock is the regional endpoint. Save before you click **Test connection**: the test uses the saved address, and so does every AI request.

**What works without an AI provider:** reading sources, reading SQL, Tableau and Power BI demand files, drawing and editing diagrams, findings from the built-in checks, comparing models, pulling physical changes into the logical model, versions, and export.

**What needs an AI provider:** reading report PDFs, screenshots, Excel, Word, PowerPoint and text demand files, generating and updating the logical model, generating and updating physical models, the AI chat, live review of your edits, Resolve on a finding, and pushing changes to a physical model.

## 4. Finding your way around

The left rail is always there:

| Icon | Goes to |
|---|---|
| **Workspace** | The list of models and recent activity. |
| **New model** | Start a new model. |
| **Architects** | The architects and their knowledge packs. |
| **AI provider** | AI settings. |

Near the bottom of the rail a small dot shows whether the app can reach its server. Hover over it to read **API online** or **API unreachable**. The app version is written along the rail.

The Sources, Demand and Design pages have a back arrow next to the title that returns to the model page.

## 5. Quick start: from files to DDL

The app comes with a sample model called **Retail sources and demand (sample)**. It has three sources (`crm_customers.csv`, `erp_schema.sql`, `web_orders.json`) and three demand files (`monthly_net_revenue.sql`, `channel_gross_revenue.sql`, `product_dashboard.twb`). If you deleted it, it does not come back; use your own files instead.

1. Set up an AI provider ([section 3](#3-before-you-start-connect-an-ai-provider)).
2. Open **Workspace** and click the sample model.
3. Look at step 1, **Sources and demand**. The files are already read.
4. In step 2, **Logical model**, click **Generate logical model**.
5. Keep **Star schema (OLAP)** as the design style, or pick another. Add guidance if you want, then click **Generate**.
6. Wait for the architect. The step shows its progress. You can leave the page; the work carries on.
7. When it is done, click **Open design** to see the bus matrix, the assumptions and which demand is served.
8. Click **Open diagram** to see and edit the logical model.
9. Back on the model page, in step 3, click **Generate physical model**.
10. Pick a target architect, for example **PostgreSQL**, and click **Hand to architect**.
11. When the physical model is ready, click **Export** in its toolbar and pick a format.

## 6. The Workspace page

The Workspace page lists your models.

- **New model** starts a new model.
- If no AI provider is set up, a banner says **No AI provider configured.** Click **Configure** to set one up.
- Five counts sit across the top: **Models**, **Logical entities**, **Physical diagrams**, **Open findings** and **Target architects**.
- The **Models** table shows each model's name, entity count, physical model count, targets and when it was last updated. Click a row to open the model.
- With no models, the page says **No models yet**. Click **Create first model** to open the New model page, where you can add source files, demand files or both, or start blank.
- **Recent activity** lists the latest changes, tagged by who made them: you, an architect, an import or the system.

## 7. Creating a model

Click **New model** in the left rail or on the Workspace page. The page is called **Start from your sources or demand**.

1. Type a **Model name**. It is required.
2. Add a **Description** if you like.
3. Drop files into **Sources · optional with demand**, or click it to browse. CSV, Excel, DDL (`.sql`), JSON and XML are accepted, including the app's Excel model template.
4. Drop files into **Demand · optional with sources**: analyst SQL, Tableau, Power BI, report PDFs or screenshots, and documents.
5. Or paste a DDL script into **Or paste DDL · added as a source**. It becomes a source called `pasted-ddl.sql`.
6. Click **Create and read files**. Each file is read in turn, and the page shows each one as it goes.

You need at least one source or demand file, or some pasted DDL. If some files cannot be read, the page says which ones, and **Open the model** takes you on. You can add other files later.

**Start blank instead (add sources later)** creates the model and opens its empty logical diagram, so you can draw it by hand.

### The Excel model template

**Download the Excel model template** gives you a workbook to fill in by hand. Its sheets are:

| Sheet | Columns |
|---|---|
| Instructions | How to fill it in |
| Entities | Entity, Schema, Definition |
| Attributes | Entity, Attribute, Data Type, Nullable, Primary Key, Unique, Default, Definition |
| Relationships | Name, Parent Entity, Child Entity, Parent Columns, Child Columns, Identifying, Cardinality |

Add the filled-in workbook as a source. The app reads it as a stated structure, with your relationships as declared links.

## 8. The model page

The model page shows the whole model in three steps, plus its views.

- **Rename** changes the name and description.
- The bin button deletes the model, after you confirm. All logical and physical diagrams, chat history and decisions go with it. This cannot be undone.

### Step 1: Sources and demand

- The **Sources** box lists the source files with their kind, structure, table count, how much was read and how many problems there were. Click a file to open it on the Sources page, or click **Open sources**.
- **Keep sample values** controls whether a few example values are kept for each source field. It is on by default. Sample values are never sent to the AI, on or off. Turning it off clears the values already kept, after you confirm. Turning it on again does not bring them back: re-read a file to collect them again. See [section 19](#19-your-data-and-the-ai).
- Drop files on the box, or click **Add files**, to add more sources.
- Under it, a compact **Manual changes** card lists your own edits to the logical model, if there are any.
- The **Demand** box shows counts of measures, attributes, filters, assumptions and gaps, and lists the demand files with their kind, who read them (the app or the AI) and how many items each gave. Click a file, or **Open demand**, to open the Demand page.

Changes to sources and demand flow into the logical model as updates you review.

### Step 2: Logical model

- **Generate logical model** starts the design. It is available once the model has at least one source or demand file.
- Once a design exists, the step shows its counts. These depend on the style: for example facts, dimensions and conformed dimensions for a star schema. It always shows how much demand is served, how many assumptions and problems there are, and how many updates wait for review.
- **Open design** opens the Design page. **Open diagram** opens the logical model in the workbench.
- **Update logical model** works in what is new in the sources and demand, including links you added yourself. A note says when there are new source fields or demand items not worked in yet.
- **Redesign from scratch** designs the logical model again.
- While the architect works, the step shows its progress and a **Cancel** button.

See [section 11](#11-generating-the-logical-model) for the details.

### Step 3: Physical models

- **Generate physical model** asks a platform architect to implement the logical model. It is available once the logical model has tables and no design is running.
- The table lists each physical model: **Platform**, **Diagram**, **Tables**, **Rels**, **Findings**, **Out of sync** and **Status**. Click a row to open it.
- **Update · N** brings N logical changes into that physical model.
- **Export** downloads its code in one of the platform's formats.
- While a physical model is being built, its row shows **Stop**. It opens the same **Stop the architect?** dialog as the workbench. Choose **Keep designing** to let it run, or **Stop and keep what is done**. Finished steps stay in the physical model, and you can continue later from where you stopped. See [section 18](#18-long-running-work).

See [section 15](#15-physical-models).

### Views

The **Views** section lists your views for each diagram. Open one to work on just its tables. You can rename a view, nest it under another view of the same model, or delete it. Deleting a view leaves its tables in the model. See [section 14.10](#1410-views).

## 9. Sources

Open the Sources page from the model page. It shows **N files · N tables · N links**, with the number of unconfirmed links, and has two tabs: **List** and **Diagram**.

### 9.1 Adding sources

Drop files anywhere on the page, or click **Add files**. Each file is read in turn. A line shows **Reading** with the file name and size, and errors stay on screen until you dismiss them.

Reading a source never uses the AI.

### 9.2 The List tab

Each file has a header:

- The file name, and its version if you have re-read it (`v2`, `v3`, and so on).
- Its kind and format, for example **DDL · PostgreSQL**.
- **Stated** if the file states its structure (DDL, XSD, JSON Schema, the Excel template, a data dictionary), or **Worked out** if the app worked out some or all of the structure from the data.
- How much was read: **Read all** the file, or **Read the first** part of it with a percentage, and how many rows were profiled.
- **N things could not be read**, if any. Click it to see where and why.
- **Re-read** and **Remove**.

Under the header, each table shows its name, the number of fields and rows, and notes such as **nested in** another table, **used by** a demand file, **partly taken over by** another table, or **kept apart from** one. Click the pencil to rename a table.

Each field shows:

| Column | Meaning |
|---|---|
| Field | The field name. **fixed** means you corrected something about it. |
| Source type | The type the file declares, or the type the app worked out. Hover to see which. |
| Logical type | The type used for design. |
| Empty | Whether the field can be empty. Hover to see how many values were empty. |
| Key | **PK** if it is a key. |
| Sure | How sure the app is about the field, as a bar and a percentage. Hover for the reason. |
| Samples | Up to three example values, or the number of distinct values. |
| Links to | The table this field links to, with the link's status. Click it to open the link. |

### 9.3 Correcting a field

Click a field to open its dialog. You can change the **Name**, **Logical type**, **Can be empty**, **Key** and **Definition**. The dialog also shows what the file declares, how sure the app is and why, value statistics and sample values.

Click **Save correction**. Corrections are kept, and they are applied again when you re-read the file.

### 9.4 Links

Links connect fields across tables, like foreign keys.

| Status | Meaning |
|---|---|
| **Declared** | The file declares it, for example a foreign key in DDL. |
| **Nested** | The data is nested, for example an array inside a JSON record. |
| **Unconfirmed** | The app suggests it. It stays unconfirmed until you decide. |
| **Confirmed** | You confirmed it, or you added it yourself. |
| **Rejected** | You rejected it. Rejected links are not used. |

Click a link to open its panel. It shows the fields on both sides and the evidence, such as matching names, compatible types and overlapping values. A suggested link also shows the app's score. A field can have more than one link, and each opens on its own.

For a suggested or declared link, choose **Confirm** or **Reject**. Your decisions are never overwritten by the app. Nested links need no decision.

**Adding a link yourself.** When the app misses a link:

1. Click **Add link**, on either tab.
2. Pick two different tables, then a field in the first and its match in the second.
3. If the link needs more than one field, click **Add field pair** for each extra match.
4. Click **Create link**.

The link shows as **Confirmed · Added by you**. Click **Update logical model** on the model page to use it where a logical table already uses both sources, then check **Design → Changes** to review or undo the update. If those tables are already joined on different fields, that join is not overwritten.

**Deleting a link.** Open a link you added and click **Delete link**. Logical tables that use it keep their joins, and are flagged for review. You can only delete links you added. Suggested and declared links can be rejected instead.

### 9.5 The Diagram tab

The Diagram tab draws the source tables grouped by file, with links as lines. Unconfirmed links are labeled **unconfirmed**. Click a line to open its link panel. Double-click a field to correct it.

### 9.6 Re-reading a file

When a source file changes, click **Re-read** and then **Choose newer file**. The app matches tables and fields by name and shows:

- **What changed**: tables and fields added (+), removed (−) or changed (~).
- **Your corrections, still in place**.
- **Corrections that no longer apply**.

If the structure is the same, the dialog says so. If the file is exactly the same as before, nothing in the model changes.

The newer file must be the same kind of file as the old one. A source built from demand cannot be re-read: add the real file as a new source instead.

### 9.7 Removing a file

Click **Remove**. Before anything happens, a preview lists the tables and fields that go, the links that go (links to another source are shown in red), and anything designed from them, which will be marked as having a problem. Click **Remove source** to go ahead, or **Keep**.

A message then offers **Undo**, which puts the source back.

### 9.8 Tables built from demand

When demand uses fields that no source has, the app creates a source table for them, marked **Built from demand**. Its types come from how the demand uses the fields. **View script** shows the DDL the demand implies.

When you later add a real file with a table of the same name, the real table takes over. See [section 10.7](#107-when-a-real-file-takes-over).

### 9.9 Manual changes

The Sources page also shows the **Manual changes** card: your own edits to the logical model. See [section 13](#13-your-own-changes-to-the-logical-model).

## 10. Demand

Open the Demand page from the model page. It shows **N files · N items** and the number of gaps, and has four tabs: **Together**, **By file**, **Assumptions** and **Unused data**.

### 10.1 Adding demand

Drop files anywhere on the page, or click **Add files**.

- SQL, Tableau and Power BI files are read by the app.
- Report PDFs, screenshots, Excel, Word, PowerPoint and text files are read by the AI. The line says **with the AI — this can take a minute**.
- **Cancel** stops the file being read, including the AI call, and skips the rest.

### 10.2 The Together tab

This tab lists every demand item from every file.

- Filter by kind: **All**, **Measure**, **Attribute**, **Filter**, **Grain**, **KPI**, **Join**. Only kinds that have items show, each with its count.
- **Show removed** includes items you removed.
- Click the star to mark an item as important. The architect gives important items priority.
- The **Files** count is highlighted when more than one file asks for the item.
- **Source fields** shows the field each item uses and how it was matched.
- Tick two or more items of the same kind and click **Merge** to combine them into the first one ticked.

Click an item to open its panel.

### 10.3 The item panel

- Rename the item with the pencil.
- **Mark important**, or **Important** to undo that.
- **Remove**, or **Put back**.
- **How it is worked out** shows the aggregation, the level and the calculation.
- **Source fields** shows how the demand names each field, the source field it is bound to, and how it was matched:

| Match | Meaning |
|---|---|
| **Same name** | The demand names this field exactly. |
| **Close name** | The names differ a little. Listed as an assumption. |
| **Assumed** | Several fields fit, or the table was a guess. Listed as an assumption. |
| **From demand** | No source has it. It was built from how the demand uses it. |
| **Set by you** | You chose or confirmed this field. |
| **Real file took over** | The field was built from demand, and a real file now provides it. |

  For a close or assumed match, click **Right** to confirm it, or pick another field from **Use another field…**. Fields the app thinks fit best are starred.

- **Asked for in N files** lists every place the item is used, with the text. If an item really stands for two things, tick the places that belong to the second one and click **Split off**.

### 10.4 The By file tab

Each demand file has its own section: what kind of file it is, who read it, a summary, the tables it uses, any problems, and its items grouped by kind. **Remove** takes the file out, with **Undo** afterwards. Removing a file also removes anything that was built only from it.

### 10.5 The Assumptions tab

Each assumption says what was assumed, why, and what it affects.

- For a field match, click **Right** or pick a different field.
- For a takeover by a real file, choose **Reverse: keep apart**, or **Use the real file** if you kept them apart before.

### 10.6 The Unused data tab

This tab lists source fields that no demand file uses, grouped by table. It helps you spot data the design may not need, or demand you have not added yet.

### 10.7 When a real file takes over

If a table was built from demand and you add a real source file with a table of the same name, the real table takes over. The logical model is updated once, and the update is flagged for review on the Design page. There you can see which fields were carried over and how the column types differ from the guesses. You choose **Use the file's types**, **Keep the guessed types** or **Widen sample-sized types**. Widening gives types worked out from fewer than 1,000 values a standard size: text to at least 255 characters, decimals to at least 18 digits, and never narrower than the guess. You can undo the takeover.

## 11. Generating the logical model

### 11.1 Design styles

| Style | Architect | What you get |
|---|---|---|
| **Star schema (OLAP)**, the default | Kimball architect | Business processes, facts with their grain, shared conformed dimensions, and a bus matrix |
| **OLTP (normalized)** | OLTP architect | Subject areas, entities with natural and surrogate keys, reference tables and associations |
| **Lakehouse** | Lakehouse architect | Raw, cleaned and serving tables with merge keys, partitioning and history |
| **Data lake** | Data lake architect | Raw datasets landed as they are, and curated datasets with formats and partitioning |
| **Time series** | Time series architect | Measurements keyed by series and time, with retention and rollups |
| **Document** | Document architect | Collections that embed or reference sub-documents, by access pattern |
| **Key-value** | Key-value architect | Item types with partition and sort key formats, and secondary indexes |

### 11.2 Starting a design

1. On the model page, in step 2, click **Generate logical model**.
2. Pick a design style. The dialog explains what the chosen architect does.
3. Optionally write **Guidance for the architect**, for example "keep customer history" or "orders and returns are separate processes".
4. Click **Generate**.

The architect reads every source and every demand file together. Where sources overlap, or demand can be read more than one way, it makes the call and lists it as an assumption. Each table and column records where it comes from. Each demand item is either served or listed as left out.

You can also start from the Design page, which offers the same choices when no design exists yet.

A model with only demand files can be designed too. Its tables are built from demand until real sources arrive.

### 11.3 While the architect works

The model page and the Design page show what the architect is doing, how many steps are done and roughly how long is left. Large models are designed in steps, and each finished step is saved. You can close the page.

To stop, click **Cancel** on the model page or **Stop and keep what is done** on the Design page.

### 11.4 Updating

When you add or change sources or demand after the design exists, the logical model is updated straight away:

- A new field in a source table that feeds exactly one designed table is added as a new column, without the AI.
- Anything else is worked in by the architect.

Each update is flagged for you to accept or undo on the Design page. If some new fields or items are still waiting, the model page says so, and **Update logical model** brings them in.

A link you add yourself is not worked in straight away. Click **Update logical model** to use it. See [section 9.4](#94-links).

### 11.5 Redesigning

**Redesign from scratch** designs the logical model again. Use it to change the design style; the style cannot change any other way.

- It deletes the current tables and assumptions, and designs new ones.
- Your locked manual changes are applied again afterwards.
- Physical models do not change until you update them.
- Every deleted and new table is its own step in History, so going back with Undo takes many steps. Save a version of the logical diagram first if you may want the old design back. See [section 14.19](#1419-versions).

## 12. The Design page

The Design page shows the logical design: what was built, from what, for which demand, and on which assumptions. Open it from the model page with **Open design**.

The header shows **Target design** with the style, the tabs, and **Open diagram**. While the architect works, a bar under the header shows what it is doing, with **Stop and keep what is done**.

### 12.1 Overview

What the overview shows depends on the style.

- **Star schema.** The architect's summary, any style checks, the **Bus matrix**, and the **Business processes**. Each bus matrix row is a business process with its fact table and grain. Each column is a dimension, marked **conformed** when two or more facts share it. A dot means the fact uses that dimension.
- **OLTP.** **Subject areas** with their tables, and **Normalization issues**.
- **Lakehouse and Data lake.** Tables by layer or zone, with format, merge keys, partitioning, history and consumers, and the lakehouse or data lake checks.
- **Time series, Document and Key-value.** Series, collections or tables with their item types and access patterns, and the checks for that style.

Click any table name to open it on the Tables tab.

At the bottom, **Design again from scratch** lets you choose a style, add guidance, and click **Replace the design**.

### 12.2 Tables

Tables are listed by role: facts, dimensions, bridges, reference, entities, associative, staging. Each row shows the role, name, grain or other key facts, how many problems it has, and which sources it is built from.

Click a table to open its panel:

- Definition, grain, history, subject area, zone, format, partitioning and other style details.
- Problems, such as a source field that is gone.
- **Built from**: the source tables.
- **Joins**: how the source tables are joined. Click **+** to add a join, the pencil to change one, or the bin to remove one. A join is one field equals another field, with **inner**, **left** or **full**.
- **Filters**, **How it is built**, and **Serves**: the demand items it serves.
- **Assumptions behind it**.
- **Columns**: each with its source fields, its expression, the demand it serves, and any problem.

Fields struck through in red no longer exist in the sources.

### 12.3 Demand

This tab says how many demand items the design serves. Each item shows the tables and columns that serve it. Items not served show **Left out** with the reason. An item that is neither served nor listed as left out is flagged.

### 12.4 Assumptions

Each assumption has a kind (**merge**, **interpretation**, **left out** or **other**), a title, the reason, and the tables, sources and demand it touches.

- **Reverse** undoes the call. For something left out, the button says **Put it in**.
- **Assume instead…** lets you write what the architect should assume. Click **Send**.

Either way the architect revises the model to match. The old assumption stays in the list, marked **You reversed this.** or **You said instead:** with your words.

### 12.5 Changes

- **Problems from sources**: tables that use a source table, join or field that has been removed or rejected, or a link you deleted. Click one to open the table.
- **Conflicts with your changes**: where the sources disagree with an edit you made yourself. See [section 13](#13-your-own-changes-to-the-logical-model).
- **Automatic updates**: each update made when sources or demand changed, with its reason, the number of changes and the tables it touched. **Accept** clears its flags. **Undo** puts the model back. Undo is refused if a later edit touched the same objects. For a takeover by a real file, **Review what changed** shows the details and the type choice.
- Older proposals, from before updates were automatic, offer **Apply** and **Dismiss**.
- Past updates are listed below, and accepted ones can still be undone.

### 12.6 Output

For time series, document and key-value designs there is an **Output** tab. It shows the design as JSON (a time series description, a JSON Schema per collection, or a key-value access model). **Refresh** regenerates it and **Download** saves it.

## 13. Your own changes to the logical model

The app keeps track of the edits you make to the logical model yourself, in the diagram or by asking the architect in chat. These are your **manual changes**.

- Each manual change is **locked** at first. The button reads **Mine wins**. When an automatic update or a revision would change it, your value is put back, and the disagreement is recorded as a conflict.
- Click the button to unlock a change. It then reads **Sources decide**, and later updates may change it.
- **Lock all** and **Unlock all** work on every change. A lock button on each table works on all of that table's changes.

For each conflict the app shows your value and the value the sources suggest:

- **Keep mine** keeps your value and clears the flag.
- **Use source** applies the sources' value as an automatic update called **Sources decide: …**, which you can undo.
- A change the sources replaced shows **Replaced by source**. **Restore mine** puts your value back.

Where you see manual changes:

- The **Manual changes** card on the Sources page, and a compact one on the model page.
- The **Manual changes** section in the Properties pane of the workbench.
- Marks on tables in the diagram.
- Conflicts on the Design page's Changes tab, and as findings with **Keep mine** and **Use source** buttons.

When you redesign from scratch, your locked changes are applied again by table and column name.

One gap: if you delete a table or a column, the architect will not quietly add it back. If you delete a relationship, a key, an index or a check, it can.

## 14. The diagram workbench

The workbench is where you see and edit a diagram. Open it from the model page, the Design page, or a diagram tab.

### 14.1 The screen

**Title bar**

- The model name, which links back to the model page.
- The diagram name. Double-click it to rename the diagram.
- A tab for each diagram of the model: **Logical**, and **Physical** with the platform name. A dot means the diagram is being built. A number shows how many logical changes are not in that physical model yet.
- **+** generates a new physical model.
- On the right: the pane controls, the live review status, and for a physical diagram a bin to delete it.

**Toolbar**

| Button | Does |
|---|---|
| **Entity** or **Table** | Adds a table (N). |
| **Relationship** | Adds a relationship (R). |
| **Layout** | Arranges the tables. L repeats the last layout. |
| Fit | Fits the diagram to the window (F). |
| Zoom in, Zoom out | Zooms. |
| Map | Shows or hides the overview map. |
| **Lines** | Chooses which relationship lines are drawn. |
| **Undo** | Undoes the last change (Ctrl+Z). |
| **Versions** | Saves a version, or goes back to one. |
| **Compare** | Physical diagrams only. Opens compare and merge, with the number of out-of-sync changes. |
| **Export** | Downloads the diagram's code. |
| **Generate physical** | Logical diagram only. Generates a physical model. |

On the right of the toolbar: **saving** while a change is saved, the platform or "logical", the design style, and counts of tables, relationships and findings.

**Canvas.** A legend in the bottom-left corner explains the lines: solid for identifying relationships, dashed for non-identifying ones. Columns are marked **N** for nullable and **NN** for not null.

**Panes.** Processes and Model explorer on the left. Properties, AI chat and Decisions on the right. Processes and Decisions start collapsed.

- Click a pane's name to collapse or expand it.
- Drag the empty part of a pane's title bar to float or move it. Double-click there to maximize it.
- The buttons on the title bar dock or float the pane, maximize or restore it, and hide it.
- Drag the edges between panes to resize them.
- The **Panes** menu ticks panes on and off, and offers **Expand all panes**, **Hide all side panes** and **Reset pane layout**. Two buttons next to it hide or show the left and right panes.

**Bottom panel.** Tabs for **Findings**, **Transformations** (medallion physical models only), **Output** and **History**. Drag the divider to resize it.

### 14.2 Selecting and moving

- Click a table to select it and show it in Properties.
- Ctrl-click (Cmd-click on a Mac) to add tables to the selection.
- Hold Shift and drag on the canvas to draw a box. Every table the box touches is selected.
- Click a line to select a relationship.
- Click empty canvas, or press Esc, to clear the selection.
- Drag tables to move them. Positions are saved.
- To relate two tables, drag from the right edge of one table to another table.

### 14.3 Keyboard shortcuts

| Key | Does |
|---|---|
| N | Add a table (an entity on a logical diagram) |
| R | Add a relationship |
| L | Lay out again with the last layout |
| F | Fit the diagram to the window |
| Delete or Backspace | Delete the selection, after you confirm |
| Esc | Clear the selection |
| Ctrl+Z (Cmd+Z on a Mac) | Undo |
| Enter in the chat box | Send. Shift+Enter starts a new line. |
| Enter or Esc in a field | Save or cancel the edit |

The shortcuts do nothing while you are typing in a field or while a dialog is open.

### 14.4 Editing tables, columns and relationships

Changes save when you press Enter or leave the field. If the server refuses a change, a message says **Change rejected** with the reason.

**Table properties**

- **Name**, **Schema**, **Role** (entity, fact, dimension, bridge, reference, staging or associative) and **Definition**.
- **Physical options**: free name and value pairs, such as `partitionBy` or `clusterBy`, that platform architects and output use.
- Redshift and S3 settings on those platforms. See [section 14.7](#147-platform-settings).
- **Manual changes**, on a logical diagram.
- **Sources**: the table's lineage, with a link to the Design page.
- **Keys, indexes & checks**. See [section 14.5](#145-keys-indexes-and-checks).
- **Submodels**: which submodels the table belongs to.
- Its findings.
- **+ Attribute** adds a column. New columns are called `new_column_N`, typed `String(100)` on a logical diagram and `varchar(100)` on a physical one.

**Column properties**

- **Name**. A migrated foreign key column is tagged **FK (migrated)**.
- **Comes from**: the source fields and expression it is built from. On a physical diagram, the logical column it came from.
- **Domain**: bind the column to a domain, create a **New domain…**, edit the domain, or unbind it. See [section 14.6](#146-domains).
- **Data type**, with suggestions. On a logical diagram a bound domain sets it.
- **Primary key**, **Nullable** and **Unique**. Turning on Primary key turns off Nullable.
- **Default**, **Allowed** values (comma separated) and **Check** expression.
- **Definition**.
- **Back to** the table.

**Relationship properties**

- **Name**, **Type** (identifying or non-identifying), **Cardinality** (zero-or-more, one-or-more, zero-or-one or exactly-one) and **Parent optional**.
- **Key migration**: the parent column each child column points to.

**New relationship.** Press R or click **Relationship**. Choose the **Parent** and **Child**, the **Type**, the **Child cardinality**, an optional **Verb phrase / name**, and whether the **Parent optional** (nullable foreign key). Click **Create**. The parent's primary key is copied into the child as foreign key columns.

### 14.5 Keys, indexes and checks

The **Keys, indexes & checks** section of a table's properties holds:

| Kind | Meaning |
|---|---|
| **AK** | Alternate key: a unique key other than the primary key |
| **IE** | Inversion entry: a non-unique index |
| **CK** | Check constraint |

Click AK, IE or CK to add one. For a key or index, click columns to add or remove them; the order you click is the order in the key. Give it a name if you like. For a check, write the expression, such as `quantity > 0`. On the canvas, columns show markers like **AK1** and **IE2**.

### 14.6 Domains

A domain is a column definition you reuse, such as `EmailAddress`.

- Create one with **+** in the **Domains** section of the Model explorer, or with **New domain…** in a column's properties.
- A domain has a **Name**, a **Logical data type**, a **Default**, **Nullable**, **Allowed values**, a **Check expression** and a **Definition**.
- Bind a column to a domain in its properties. The domain then controls the column's nullability, default, allowed values and check. On a logical diagram it controls the data type too. Physical columns keep their own data type.
- Saving a domain updates every column bound to it.
- Deleting a domain leaves the bound columns with their current values.

### 14.7 Platform settings

**Amazon Redshift tables** have a **Redshift distribution & sort** section: **Dist style** (AUTO, EVEN, KEY or ALL), **Dist key**, **Sort key**, **Sort style** (compound or interleaved) and **Encoding**.

**Amazon Athena and Amazon EMR tables** have an **S3 table (Glue catalog)** section:

- **Format**: iceberg, parquet or orc.
- **Partition by**: columns. Iceberg tables can also use transforms: year, month, day, hour, bucket and truncate. The field suggests them in the platform's spelling, such as `day(order_date)` on Athena and `days(order_date)` on EMR. Parquet and ORC partitions are folders, so they take plain columns only.
- **Location**: leave it empty to use the placeholder bucket `s3://your-data-lake-bucket` in the script.
- **Compression**: default, snappy, zstd or gzip.

### 14.8 The Model explorer

The Model explorer lists everything in the diagram, in five sections: **Submodels**, **Views**, **Entities** (or **Tables**), **Relationships** and **Domains**. **Jump to search…** moves to a section.

Each section has a search box and a filter:

| Section | Filters |
|---|---|
| Submodels | Top level, Nested, With members, Empty, Contains selection, Medallion layers |
| Views | Top level, Nested, With members, Empty, Contains selection |
| Entities or Tables | Selected, With findings, Manual changes, No primary key, and each role |
| Relationships | Touches selection, Identifying, Non-identifying, and each cardinality |
| Domains | In use, Unused, Nullable, Required |

**Clear all** removes every filter.

In the table list:

- Click a table to select it. Ctrl-click or Shift-click to select several.
- Expand a table to see its columns. Hover to add a column or delete the table.
- Double-click a name to rename it.
- Drag tables onto a submodel or a view.
- Right-click for **Move to submodel**, **Add to view**, **Add related to view** and **Add feeder tables to view** (when a view is open), **Copy to another diagram…** and **Delete from model**.

### 14.9 Submodels

A submodel is a part of one diagram, with its own layout. Use submodels to split a large diagram into areas.

- Click **+** next to **Submodels** to create one. Selected tables go into it. Double-click it to rename it.
- Click a submodel to open it. A dark banner shows its name and how many tables it holds. Click × to go back to the main diagram.
- Submodels can be nested. Hover over a submodel and click **+** to create one inside it.
- Moving tables into a submodel also adds them to its parent submodels and takes them out of its sibling submodels.
- **Main diagram** always holds every table. Dropping tables on it takes them out of the open submodel.
- Pressing N inside a submodel or a view creates the new table there.
- Deleting a submodel keeps its tables in the model. Its nested submodels move up a level.
- Medallion physical models have one submodel per layer. A layer holds only that layer's tables.

### 14.10 Views

A view is a named collection of tables from one model, with its own layout. Use views for business processes or topics. A table can be in any number of views, and views never mix models.

- Click **+** next to **Views** to create one. Selected tables go into it.
- Add tables by dragging them onto the view, with **Add to view**, or from the selection bar.
- Open a view by clicking it in the explorer, or from the Views section of the model page. A teal banner shows the view's name and model, with:
  - **Add related**: adds the tables linked by a relationship to the selected tables, or to every table in the view.
  - **Add feeders** (medallion only): adds the bronze and silver tables that load the selected tables.
  - × to go back to the main diagram.
- Views can be nested. Hover over a view and click **+** to create one inside it.
- Right-click a view for **Rename**, **Move under** another view (or **Top level**), and **Delete view**.
- Edits inside a view change the real tables. Deleting a table from a view asks whether to **Delete from model** or **Remove from view**.

### 14.11 Processes

The **Processes** pane lists the business processes from a star schema design, with their facts, dimensions, table counts and how much demand each serves.

- Search, and sort by **Name**, **Table count** or **Demand served**.
- Tick processes to show only their tables on the canvas. **Select all**, **Only matches** and **None** help with the ticking.
- **Show all tables** goes back to everything.
- **Keep layout** saves the positions shown in the current diagram, view or submodel.
- **Save as view** turns the focused tables into a new view.

Focusing never changes the model.

### 14.12 Working with several tables at once

When you select two or more tables, a selection bar appears:

- **chat focus**: your next chat message is about these tables.
- **Move to submodel** and **Add to view**, including **New view with these**.
- **Add related**, **Add feeders** and **Remove from view**, when a view is open.
- **Remove from** the open submodel.
- **Copy to…**: copies the tables to another diagram, in this model or another. The copies are new tables with their columns, keys, checks, and the relationships among them. Names that already exist get a suffix. Data types are copied as they are.
- **Delete**, after you confirm.
- **Clear**, or Esc.

### 14.13 Layout and lines

**Layout** arranges the tables in the current diagram, submodel or view:

| Layout | Arranges |
|---|---|
| **Constellation** | One star per business process, with shared dimensions between the stars. Without any fact table it uses the left-to-right flow. |
| **Grid** | An even, compact grid in the current reading order |
| **Alphabetical** | An even grid ordered by name |
| **Left-to-right flow** | Parents to the left of the tables that reference them |

Press L to repeat the last layout.

**Lines** chooses which relationship lines are drawn:

| Choice | Draws |
|---|---|
| **All relationships** | Every line |
| **Relationships of visible tables** | Lines between tables in view |
| **Relationships of selected tables** | Only lines that touch the selection. Related tables move next to the selection. |
| **Hide all** | No lines |

With **Relationships of selected tables**, related tables move next to the selection without saving. Click **Keep this arrangement** to save where they are.

### 14.14 The AI chat

The **AI chat** pane talks to the architect of this diagram: the logical architect on a logical diagram, the platform architect on a physical one.

- Type a question or an instruction and press Enter. For example: "Why is order_date a date and not a timestamp?" or "Split the address columns into their own table."
- The selected table is the context of your message. With several tables selected, they are the focus.
- The architect's reply lists each change it made, with a tick. Lines across the chat mark events, such as an applied update.
- Changes made from the chat go through the change log, so **Undo** reverses them.
- On a logical diagram, changes you ask for in chat count as your manual changes.

**Live review.** About four seconds after you stop editing, the architect reviews your unreviewed edits. The title bar shows **Review queued**, then **Architect is reviewing**. The review never changes the model. If an edit looks wrong, it says so in the chat and may add findings. If every edit is fine, it says nothing. If the review fails, the title bar shows why, with **Retry**.

### 14.15 Decisions

The **Decisions** pane lists the design decisions the architect recorded: the object, a title, the reasoning, and the practice it follows from the architect's knowledge pack. Click the object name to select it.

### 14.16 Findings

The **Findings** tab in the bottom panel lists problems and suggestions.

- **open** shows open findings. **all** includes resolved and dismissed ones.
- Severity: **critical** will fail or lose data on the target, **warning** is likely a design problem worth fixing, **info** is a suggestion that is safe to leave.
- The source says where the finding came from: **lint** (the built-in checks), **architect**, **lineage** (a source problem), **update** (an automatic update to review) or **manual** (a conflict with your change).
- Click a finding to select the object.
- **Resolve** asks the architect to fix it. If it needs more from you, it makes no change and says so in the chat.
- **Dismiss** hides it. Click the status of a dismissed finding to open it again.
- Conflicts with your manual changes offer **Keep mine** and **Use source** instead.

Built-in checks run after every change. A finding from the checks clears itself once the problem is gone.

### 14.17 Output and export

The **Output** tab shows the generated code with line numbers. Pick a format with the buttons along its top. **Copy** copies it and **Download** saves it. When a submodel, layer or view is open, the output covers only its tables.

**Export** in the toolbar downloads a file in the chosen format. With a submodel or view open, the menu offers its tables first and the whole diagram second.

Open critical findings are listed as comments at the top of the script.

| Diagram | Formats |
|---|---|
| Logical, relational styles | ANSI SQL DDL |
| Logical, time series | Time series description (JSON) |
| Logical, document | JSON Schema per collection |
| Logical, key-value | Key-value access model (JSON) |
| PostgreSQL | PostgreSQL DDL |
| Microsoft Fabric | Fabric Lakehouse - Spark SQL (Delta), Fabric Lakehouse - PySpark notebook, Fabric Warehouse - T-SQL DDL |
| Amazon Redshift | Amazon Redshift DDL |
| Amazon Athena | Amazon Athena DDL (Glue catalog) |
| Amazon EMR | Amazon EMR - Spark SQL, Amazon EMR - PySpark script |

### 14.18 History and Undo

The **History** tab lists the latest 300 changes: who made them, the action, a summary and when. Your changes that the architect has not reviewed yet are tagged **unreviewed**.

**Undo**, **Undo last** or Ctrl+Z reverses the most recent change, whoever made it. Press it again to go further back.

Things to know:

- There is no redo.
- Imports cannot be undone.
- Submodels, views and transformations are not part of Undo.

### 14.19 Versions

Click **Versions** to save the diagram as it is now, or go back to an earlier version.

- Under **Save the diagram as it is now**, give the version a **Name** and an optional **Note**, then click **Save**. A version keeps tables, columns, keys, relationships, positions and submodels, and transformations on medallion diagrams.
- Rename or delete versions in the list.
- **Restore** replaces the diagram's content with that version. It shows in History as one step, so **Undo** puts the current content back.
- A version shows **Can't be restored.** when something it relies on is gone.
- Wait until the diagram is ready before restoring.

### 14.20 Large models

The workbench handles models with hundreds of tables:

- Zoomed out, tables are drawn more simply: a header with a column count from 20% zoom, and a named box below that. The full column list shows from 45% zoom.
- A table shows 20 non-key columns, then **+N more**. Click it to see the rest.
- The overview map starts hidden above 250 tables. Turn it on with the map button.
- **Lines**, **Processes**, submodels and views help you work on part of the model at a time.

## 15. Physical models

### 15.1 Generating a physical model

1. Click **Generate physical model** on the model page, **+** next to the diagram tabs, or **Generate physical** in the logical diagram's toolbar.
2. Pick a **Target architect**: PostgreSQL, Azure OneLake (Microsoft Fabric), Amazon Redshift, Amazon Athena (S3 + Glue) or Amazon EMR (Spark on S3 + Glue).
3. For Fabric, Athena and EMR, choose a **Lake architecture**:
   1. **Single model**: one consumption-ready (gold) schema.
   2. **Medallion**: bronze, silver and gold layers, each in its own submodel, with the transformations between them.
4. Name the diagram, or keep the default of model and target.
5. Add **Extra instructions** if you like, for example "partition order facts by month; keep audit columns".
6. Click **Hand to architect**.

A model can have one physical model per platform and architecture. If one already exists, the dialog says so and offers **Update** with its name instead.

### 15.2 While the architect works

The diagram shows **Designing the physical model** with the steps done, the steps left and the time left. Large models are worked through in steps, and each finished step is saved, so you can close the page and come back.

**Stop** asks **Stop the architect?**:

- **Stop and keep what is done** keeps the finished steps and puts them into the physical model. The rest is listed as not converted yet.
- **Keep designing** carries on.

When a conversion stopped or failed part way, a panel offers **Continue the remaining N steps**. If it ended with no tables at all, the diagram shows **Conversion failed** or **Conversion cancelled** with **Try again** and **Check AI settings**.

### 15.3 Medallion models and transformations

A medallion physical model opens on its gold layer. The layer switcher at the top of the canvas moves between **All layers**, bronze, silver and gold.

The **Transformations** tab in the bottom panel lists how each table is loaded: **Source → Bronze**, **Bronze → Silver** and **Silver → Gold**. Each transformation has:

- A **Name** and a **Target** table.
- A **Load pattern**: append, overwrite, merge, scd2 or incremental.
- **Logic**: filters, joins, deduplication rules, conformance and data quality checks.
- **Column mappings**: an SQL expression for each target column. Click **Add mapping** to add one.
- For bronze, the **Source system**.

Transformations are a design record for now. The app does not generate load code from them yet.

### 15.4 Keeping physical models up to date

When the logical model changes, physical models fall out of sync:

- A number on the diagram tab and in the model page's **Out of sync** column shows how many logical changes are missing.
- Tables with differences show a marker in their header, in the logical diagram (one per physical model) and in the physical diagram. Hover over it to see the differences. Click it to open compare for that table.

You can bring changes in three ways:

1. **Update · N** on the model page brings in every logical change. The architect works through them as a job, and the diagram says it is bringing in changes from the logical model.
2. Generating again for the same platform offers **Update** for the existing model, which does the same.
3. **Compare** lets you choose change by change. See [section 16](#16-compare-and-merge).

## 16. Compare and merge

Compare shows the differences between the logical model and one physical model, and lets you move changes either way. Open it with **Compare** in a physical diagram's toolbar, or from a marker on a table.

### 16.1 The page

- The header names the logical and physical models, the platform, and when they were last converted or synced.
- Counts: **to resolve**, **from logical**, **from physical**, **by design** and **ignored**.
- Filters: **Tables**, **Columns**, **Keys & checks** and **Relationships**; **Show by-design differences**; **Show ignored**; and **Filter by name**. Opened from a table marker, the page shows only that table until you clear the **Table:** chip.
- Each difference has a status: **Logical only**, **Physical only** or **Different**.

"By design" differences are expected ones, and each shows its reason. For example: the architect added a date dimension, surrogate keys, audit columns or an index at conversion; the platform lacks the feature (Redshift has no indexes, for example); the difference is only naming style or type mapping; or nothing has changed on either side since the last conversion or sync. They are hidden unless you ask to see them.

When there is nothing left, the page says **Nothing to resolve**.

### 16.2 Matching

The app matches objects by lineage and by name. When it gets a match wrong:

- On an unmatched row, use the pair list to match it with an object on the other side.
- On a matched row, the unpair button says the two are not the same object.
- The reset button returns a row to automatic matching.

### 16.3 Acting on differences

Tick differences, then use the bar at the bottom:

- **Ignore** hides them from the counts. **Stop ignoring** brings them back.
- **Push to physical** asks the platform architect to plan the change.
- **Pull to logical** copies the physical values into the logical model.

**Pushing.** The dialog shows **The architect is planning the change…** with progress, and you can stop it. Then it shows the architect's reply, the planned operations with a tick box each, the **Decisions the architect will record**, and any **Open questions**. Untick operations you do not want and click **Apply N operations**. If the architect proposes no change, the button says **Mark as in sync**.

**Pulling.** No AI is involved. Names are converted to the logical naming style and types are mapped back to logical types. Items that exist only in the logical model are deleted from it, and the confirmation says how many.

After a push or pull, a banner shows how many changes were applied, with **Undo** for the whole batch.

## 17. Architects and their knowledge packs

Click **Architects** in the left rail. Each architect carries a knowledge pack that shapes how it designs:

- **Logical model architects**: Kimball (star schema), OLTP, Lakehouse, Data lake, Time series, Document and Key-value.
- **Platform architects**: PostgreSQL, Azure OneLake (Microsoft Fabric), Amazon Redshift, Amazon Athena (S3 + Glue) and Amazon EMR (Spark on S3 + Glue).

Each row shows the architect's description, output formats, how many practices are on, and how many diagrams it has designed. Click one to edit its pack:

- **Description**.
- **Persona · system prompt**: who the architect is and how it argues.
- **Naming conventions · markdown**.
- **Type mapping** (platform architects): logical type, physical type and notes. **+ Row** adds a mapping. With no mappings, the architect uses its judgement.
- **Best practices**: filter by category, switch each practice on or off, edit it, or delete it. **+ Practice** adds one with a **Title**, a **Category** and **Markdown guidance**.

Click **Save changes** to save the pack. Practices save on their own with **Save practice**.

Your edits are kept: the app only adds packs that are missing when it starts. Decisions show which practice they follow.

## 18. Long-running work

Designing, revising, converting, updating and planning pushes run as jobs.

- **Design from the sources**, **Revision** and **Update from new sources and demand** work on the logical model.
- **Conversion to physical**, **Update from the logical model** and **Push plan** work on physical models.

While a job runs, its panel shows how many steps it has, the estimate when it started, the steps done and left, and the time left. **Stop and keep what is done** stops it and keeps every finished step.

When a job ends, its panel shows a message and what it covered, such as "120 of 124 tables covered". **N left out** lists what it could not do, with the reason. A job that stopped or failed part way offers **Continue the remaining N steps**.

Jobs live on the server. You can close the browser while one runs. If the server restarts, running jobs carry on from their last finished step. Physical models stay marked **Converting** or **Updating** while they wait. If a build or update could not carry on, the diagram says it stopped during a restart. Completed tables are kept, and **Continue the remaining N steps** shows if there are saved steps left.

## 19. Your data and the AI

### 19.1 What the app keeps

- **Source files are not stored.** The app keeps tables, fields, types, keys, row counts and value counts.
- When **Keep sample values** is on, it also keeps up to five sample values per field, each field's smallest and largest value, and, for fields that look like ids or keys, short fingerprints (hashes) of up to 2,000 values. The fingerprints are used to suggest links.
- Turning the switch off clears all of these. Links are then suggested from names and types alone.
- **Demand files are not stored.** The app keeps the items found, with short excerpts showing where each is used.

### 19.2 What is sent to the AI provider

| When | What is sent |
|---|---|
| Designing or updating the logical model | Source table and field names, types, keys, row counts and short notes; links; demand items with their calculations; your guidance |
| Reading a report or document | PDFs and screenshots are sent whole. Excel, Word, PowerPoint and text files are sent as extracted text. A list of known source field names goes with them. |
| Converting, updating or pushing to a physical model | The model content and the architect's knowledge pack, with your instructions |
| Chat, live review and Resolve | The model content, recent chat, recorded decisions, and your message or edits |

Source files themselves are never sent.

Sample values are never sent to the AI, whether **Keep sample values** is on or off. The switch only controls what is kept, and so what the app can show and use to suggest links.

### 19.3 Keys

API keys are encrypted when stored and are never shown again.

## 20. File types and limits

### 20.1 Sources

| Kind | Extensions | How much is read |
|---|---|---|
| Delimited text | `.csv`, `.tsv`, `.txt`, `.psv`, `.dat`, `.tab` | The first 64 MB |
| Excel | `.xlsx`, `.xlsm` | Workbooks up to 100 MB. Larger ones are not read. You can pick an old `.xls` file, but it is not read: save it as `.xlsx` and add that. |
| DDL | `.sql`, `.ddl` | The first 100 MB. SQL Server, MySQL, PostgreSQL, Oracle and Snowflake scripts are recognized; anything else is read as ANSI SQL. |
| JSON | `.json`, `.jsonl`, `.ndjson` | The first 100 MB. JSON Schema files are read as stated structure. |
| XML | `.xml`, `.xsd` | The first 64 MB |

At most 200,000 rows of each table are profiled. Files with other extensions are checked to see what they contain.

### 20.2 Demand

| Read by | Extensions | Limits |
|---|---|---|
| The app | `.sql`, `.hql`, `.pgsql`, `.tsql`, `.twb`, `.twbx`, `.pbit`, `.pbix`, `.bim` | The first 40 MB of a file |
| The AI | `.pdf`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.xlsx`, `.xlsm`, `.docx`, `.pptx`, `.txt`, `.md` | The first 40 MB of a file. PDFs up to 30 MB and images up to 5 MB, sent whole. Excel: the first 300 rows and 40 cells of each sheet. Text is capped at 300,000 characters. |

## 21. Troubleshooting

| You see | What it means, and what to do |
|---|---|
| **No AI provider configured.** | Set one up under **AI provider**. |
| "The AI provider is not configured. Open Settings to set it up." | Same. Designing needs a provider. |
| "Reports, screenshots and documents are read by the AI; SQL and BI report definitions are not." | You added a demand file the AI must read, and no provider is set up. |
| "Authentication failed (401)" or (403) | The API key is wrong or lacks access. Enter it again under **AI provider**. |
| "Model not found (404)" | The model id is wrong for this provider. Pick one of the suggestions, or check the id with the provider. |
| "The AI provider kept limiting requests (429)" or (529) | The provider is rate limiting or overloaded. Wait a few minutes, then continue the job. |
| "The architect did not answer. Check AI settings and try again." | The AI call failed. Test the connection, then try again. |
| "Could not reach the server. It may be restarting; try again in a few seconds." | The server is restarting or down. The dot in the left rail shows **API unreachable** meanwhile. |
| **Change rejected** | The server refused an edit. The message says why. |
| "Nothing to undo" | There is no earlier change that can be undone. |
| **Read the first** part of a file | The file is larger than the app reads. The rest was skipped. |
| **N things could not be read** | Click it to see which parts and why. |
| An `.xls` file is refused | Save it as `.xlsx` and add it again. |
| **Generate physical model** is greyed out | The logical model needs tables first, and no design may be running. |
| "already implements this logical model" | That platform has a physical model already. Use **Update** instead. |
| The design style cannot be changed | Use **Redesign from scratch** and pick the new style. |
| **Conversion failed** | Click **Try again**, or **Check AI settings**. |
| A diagram says the build or update stopped during a server restart | Completed tables are still there; do not delete the diagram. Click **Continue the remaining N steps** if it shows. Otherwise, click **Try again** if the diagram is empty, or **Update** on the model page if it has tables. |
| **The architect needs more from you** after Resolve | The architect made no change. Read its question in the chat and answer it. |
