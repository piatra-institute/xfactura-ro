-- Written by hand: 609 (trade discounts received) and 709 (trade discounts granted) reduce the
-- expenses and the revenue they stand beside, so 609 has a credit balance and 709 a debit one
-- (OMFP nr. 1.802/2014, the function of the accounts). The chart gives new companies that nature
-- (core ro/data/ro-chart.json); existing companies' accounts gain it here, the synthetics and
-- their analytics alike. No posted line changes. The update guard is dropped first; ensureInvariants reinstalls it after the migrations.
DROP TRIGGER IF EXISTS `inv_account_update`;--> statement-breakpoint
UPDATE `acc_accounts` SET `nature` = 'credit'
WHERE (`code` = '609' OR `code` LIKE '609.%') AND `nature` = 'debit';--> statement-breakpoint
UPDATE `acc_accounts` SET `nature` = 'debit'
WHERE (`code` = '709' OR `code` LIKE '709.%') AND `nature` = 'credit';
