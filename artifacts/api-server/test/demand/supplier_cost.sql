-- Cost by supplier
SELECT c.supplier_code, SUM(c.unit_cost) AS total_cost
FROM finance.cost_ledger c
WHERE c.posted_on >= '2024-01-01'
GROUP BY c.supplier_code;
