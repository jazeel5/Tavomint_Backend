// Inputs have passed schemas.customer. The combined field replaces the optional
// contact slot; legacy separate fields preserve any sibling omitted by a client.
// For updates, supply the customer row selected under the transaction's row lock.
export function mergeCustomerContact(input, stored = {}) {
  if (input.optionalContact !== undefined) {
    return input.optionalContact.includes('@')
      ? { email: input.optionalContact, alternatePhone: '' }
      : { email: '', alternatePhone: input.optionalContact };
  }
  return {
    email: input.email ?? stored.email ?? '',
    alternatePhone: input.alternatePhone ?? stored.alternatePhone ?? '',
  };
}
