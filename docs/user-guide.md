# User guide

## Stop and continue a physical build

Under **Physical models** on the model page or in the diagram, select **Stop**. Choose **Keep designing** to leave the build running, or **Stop and keep what is done** to keep tables from finished steps.

Open the physical diagram to inspect those tables and see which ones have not yet been converted. Choose **Continue the remaining steps** in the conversion panel to finish the build. The button shows the number of steps left.

## Keep sample values

On the model page under **Sources**, turn **Keep sample values** on to see a few examples per field in the Sources list and let the app compare values when suggesting links. **Samples are never sent to AI**, whether the switch is on or off.

Confirming **Off** clears this model’s saved samples and keeps no new ones. You can still see counts and get link suggestions based on field names and types. Turning it back on does not restore cleared samples. Re-read a file to collect examples again.

## After a server restart

A running physical build or update continues automatically. The model stays marked **Converting** or **Updating** while it waits for its next step. If the job stopped instead, open the diagram and choose **Continue** for any remaining saved steps. Completed work stays in the model.

## Use a private AWS Bedrock endpoint

In **Settings → AWS Bedrock**, enter the trusted runtime endpoint in **Base URL**. Do not append the model or operation path. Leave it blank to use the normal regional endpoint. Choose **Save**, then **Test connection**. Both the test and model requests use the saved address.

## Choose SQL demand files

Use **Demand** on New model, the model page or the Demand page to select `.sql`, `.hql`, `.pgsql` and `.tsql` queries. For source workbooks, save older `.xls` files as `.xlsx` before importing.

## Create your first model

From an empty Workspace, select **Create first model** to open **New model**. Enter a name and add source files, demand files or both, then choose **Create and read files**. To create a blank logical model without files, choose **Start blank instead**.

## Link source fields yourself

On **Sources**, choose **Add link** from List or Diagram. Pick two different tables, then match a field in the first table to its counterpart in the second. For a composite link, use **Add field pair** for each additional match. Select **Create link**. The link appears as **Confirmed · Added by you**. Select it to see each pair.

Choose **Update logical model** to use the link where a logical table already uses both sources. Check **Design → Changes** to review or undo the update. An existing join on different fields is not overwritten.

Select your link and choose **Delete link** to remove it. Logical tables that relied on it are flagged in Design and findings. For suggested and file-declared links, confirm or reject the link instead of deleting it.
