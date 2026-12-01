const aca = ".internal.gentleriver-81abd7bc.eastasia.azurecontainerapps.io";

export function bookingOrigins(accountApi: string) {
  for (const suffix of ["", "-test"]) {
    if (accountApi === "https://account-api" + suffix + aca)
      return {
        account: "https://account" + suffix + ".alive.org.tw",
        booking: "https://booking" + suffix + ".alive.org.tw",
        operations: "https://operations-api" + suffix + aca,
      };
  }
  throw Error("invalid_booking_deployment");
}
